"""
snmp_v3.py - SNMPv3 (USM, RFC 3414) für das snmpbar-Backend.

Bewusst nur die Stufe authPriv: HMAC-SHA-2 (RFC 7860) mit AES-128 (RFC 3826). MD5, SHA-1 und DES gelten als
gebrochen bzw. veraltet, AES-192/256 ist für SNMP nicht fertig standardisiert.

Kein Rückfall auf v1/v2c: Schlägt v3 fehl, gibt es einen SnmpV3Error mit Meldung für die Oberfläche.
Kennwörter und abgeleitete Schlüssel bleiben im Speicher, sie werden nie auf Platte oder nach /dev/shm geschrieben.
"""

import hashlib
import hmac
import os
import socket
import struct
import time

MSG_MAX_SIZE = 65507
FLAG_AUTH, FLAG_PRIV, FLAG_REPORTABLE = 0x01, 0x02, 0x04
PDU_GET, PDU_RESPONSE, PDU_REPORT = 0xA0, 0xA2, 0xA8

# Name -> (Hashfunktion, Länge der gekürzten Prüfsumme in Byte)
AUTH_PROTOCOLS = {
    "SHA256": ("sha256", 24),
    "SHA384": ("sha384", 32),
    "SHA512": ("sha512", 48),
}

# usmStats-Zähler 1.3.6.1.6.3.15.1.1.<n>.0 in Report-PDUs
USM_STATS = bytes([0x2B, 6, 1, 6, 3, 15, 1, 1])
REPORTS = {
    1: ("sec_level", "Verfahren passt nicht – am Gerät müssen SHA-2 und AES128 eingestellt sein"),
    2: ("time_window", "Zeitabgleich mit dem Gerät fehlgeschlagen"),
    3: ("unknown_user", "SNMPv3-Benutzer am Gerät unbekannt"),
    4: ("unknown_engine", "Engine-ID vom Gerät abgelehnt"),
    5: ("wrong_auth", "Kennwort oder Verfahren der Authentifizierung falsch"),
    6: ("wrong_priv", "Kennwort oder Verfahren der Verschlüsselung falsch"),
}


class SnmpV3Error(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# --- BER (streng: wirft ValueError bei ungültigen Daten) ---

def tlv(tag, value):
    n = len(value)
    if n < 0x80:
        return bytes([tag, n]) + value
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([tag, 0x80 | len(raw)]) + raw + value


def integer(value):
    return tlv(0x02, value.to_bytes(value.bit_length() // 8 + 1, "big", signed=True))


def read_tlv(data, offset, expected=None):
    """Liefert (Tag, Wert, Beginn des Werts, nächster Offset)."""
    if offset + 2 > len(data):
        raise ValueError("TLV abgeschnitten")
    tag, length, start = data[offset], data[offset + 1], offset + 2
    if length & 0x80:
        count = length & 0x7F
        if not 1 <= count <= 4 or start + count > len(data):
            raise ValueError("ungültige Länge")
        length = int.from_bytes(data[start:start + count], "big")
        start += count
    end = start + length
    if end > len(data):
        raise ValueError("TLV länger als die Daten")
    if expected is not None and tag != expected:
        raise ValueError("unerwarteter Tag")
    return tag, data[start:end], start, end


def read_int(data, offset):
    _, raw, _, end = read_tlv(data, offset, 0x02)
    return int.from_bytes(raw, "big", signed=True), end


# --- Schlüssel und Verschlüsselung ---

def localized_key(hash_name, password, engine_id):
    """Kennwort -> Schlüssel für genau dieses Gerät (RFC 3414, Anhang A.2)."""
    pw = password.encode("utf-8")
    size = 1048576
    ku = hashlib.new(hash_name, (pw * (size // len(pw) + 1))[:size]).digest()
    return hashlib.new(hash_name, ku + engine_id + ku).digest()


def _aes(key, boots, engine_time, salt):
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    return Cipher(algorithms.AES(key), modes.CFB(struct.pack(">II", boots, engine_time) + salt))


class SnmpV3Session:
    """Abfragesitzung zu einem Gerät; Engine-ID und Gerätezeit werden bei der ersten Abfrage ermittelt."""

    def __init__(self, host, user, auth_pass, priv_pass="", auth_proto="SHA256", timeout=2.0, port=161):
        if not user:
            raise SnmpV3Error("config", "SNMPv3-Benutzer fehlt in den Einstellungen")
        if not auth_pass:
            raise SnmpV3Error("config", "SNMPv3-Kennwort fehlt in den Einstellungen")
        if auth_proto not in AUTH_PROTOCOLS:
            raise SnmpV3Error("config", f"Unbekanntes Authentifizierungsverfahren: {auth_proto}")
        try:
            import cryptography  # noqa: F401
        except ImportError:
            raise SnmpV3Error("dependency", "Paket python3-cryptography fehlt (für SNMPv3 nötig)")
        self.user = user.encode("utf-8")
        self.hash, self.mac_len = AUTH_PROTOCOLS[auth_proto]
        self._auth_pass, self._priv_pass = auth_pass, priv_pass or auth_pass
        self.timeout = timeout
        self.engine_id, self.boots, self.engine_time, self._synced_at = b"", 0, 0, 0.0
        self._auth_key = self._priv_key = b""
        self._msg_id = int.from_bytes(os.urandom(3), "big")
        try:
            family, kind, proto, _, addr = socket.getaddrinfo(host, port, type=socket.SOCK_DGRAM)[0]
            self._sock = socket.socket(family, kind, proto)
            self._sock.connect(addr)  # nur Antworten dieses Geräts annehmen
        except OSError:
            raise SnmpV3Error("unreachable", "Gerät nicht erreichbar (Adresse prüfen)")

    def close(self):
        self._sock.close()

    # -- Nachricht bauen und lesen --

    def _build(self, pdu, secured):
        scoped = tlv(0x30, tlv(0x04, self.engine_id) + tlv(0x04, b"") + pdu)
        flags, user, salt, mac = FLAG_REPORTABLE, b"", b"", b""
        engine_time = self.engine_time
        if secured:
            flags |= FLAG_AUTH | FLAG_PRIV
            user, salt, mac = self.user, os.urandom(8), bytes(self.mac_len)
            engine_time += int(time.monotonic() - self._synced_at)
            enc = _aes(self._priv_key, self.boots, engine_time, salt).encryptor()
            scoped = tlv(0x04, enc.update(scoped) + enc.finalize())
        header = tlv(0x30, integer(self._msg_id) + integer(MSG_MAX_SIZE) + tlv(0x04, bytes([flags])) + integer(3))

        def message(checksum):
            usm = tlv(0x30, tlv(0x04, self.engine_id) + integer(self.boots) + integer(engine_time)
                      + tlv(0x04, user) + tlv(0x04, checksum) + tlv(0x04, salt))
            return tlv(0x30, integer(3) + header + tlv(0x04, usm) + scoped)

        if secured:
            mac = hmac.new(self._auth_key, message(mac), self.hash).digest()[:self.mac_len]
        return message(mac)

    def _parse(self, raw, secured):
        """Liefert (PDU-Tag, PDU-Inhalt). ValueError: Paket ungültig oder nicht für diese Anfrage."""
        _, msg, msg_at, _ = read_tlv(raw, 0, 0x30)
        version, off = read_int(msg, 0)
        _, header, _, off = read_tlv(msg, off, 0x30)
        msg_id, hoff = read_int(header, 0)
        if version != 3 or msg_id != self._msg_id:
            raise ValueError("gehört nicht zu dieser Anfrage")
        _, hoff = read_int(header, hoff)
        _, flag_raw, _, _ = read_tlv(header, hoff, 0x04)
        flags = flag_raw[0] if flag_raw else 0

        _, usm_raw, usm_at, off = read_tlv(msg, off, 0x04)
        _, usm, seq_at, _ = read_tlv(usm_raw, 0, 0x30)
        _, engine_id, _, u = read_tlv(usm, 0, 0x04)
        boots, u = read_int(usm, u)
        engine_time, u = read_int(usm, u)
        _, user, _, u = read_tlv(usm, u, 0x04)
        _, mac, mac_at, u = read_tlv(usm, u, 0x04)
        _, salt, _, _ = read_tlv(usm, u, 0x04)

        authenticated = bool(secured and flags & FLAG_AUTH)
        if authenticated:
            pos = msg_at + usm_at + seq_at + mac_at
            blank = raw[:pos] + bytes(len(mac)) + raw[pos + len(mac):]
            expected = hmac.new(self._auth_key, blank, self.hash).digest()[:self.mac_len]
            if engine_id != self.engine_id or user != self.user or not hmac.compare_digest(expected, mac):
                raise ValueError("Prüfsumme der Antwort falsch")

        encrypted = bool(flags & FLAG_PRIV)
        _, scoped, _, _ = read_tlv(msg, off, 0x04 if encrypted else 0x30)
        if encrypted:
            if not authenticated or len(salt) != 8:
                raise ValueError("unerwartet verschlüsselt")
            dec = _aes(self._priv_key, boots, engine_time, salt).decryptor()
            _, scoped, _, _ = read_tlv(dec.update(scoped) + dec.finalize(), 0, 0x30)
        _, _, _, s = read_tlv(scoped, 0, 0x04)
        _, _, _, s = read_tlv(scoped, s, 0x04)
        pdu_tag, pdu, _, _ = read_tlv(scoped, s)

        # Messwerte nur annehmen, wenn sie geprüft und verschlüsselt ankamen (kein Herunterstufen)
        if pdu_tag != PDU_REPORT and not (authenticated and encrypted):
            raise ValueError("Antwort nicht geschützt")
        # Gerätezeit nur aus der Erkennung oder aus geprüften Antworten übernehmen
        if not secured or authenticated:
            self.engine_id, self.boots, self.engine_time = engine_id, boots, engine_time
            self._synced_at = time.monotonic()
        return pdu_tag, pdu

    def _exchange(self, pdu, secured):
        for _ in range(2):
            self._msg_id = (self._msg_id + 1) & 0x7FFFFFFF
            try:
                self._sock.send(self._build(pdu, secured))
                deadline = time.monotonic() + self.timeout
                while (remaining := deadline - time.monotonic()) > 0:
                    self._sock.settimeout(remaining)
                    try:
                        return self._parse(self._sock.recv(65535), secured)
                    except (ValueError, OverflowError, struct.error):
                        continue
            except OSError:
                continue
        raise SnmpV3Error("unreachable", "Keine gültige SNMPv3-Antwort vom Gerät" if secured
                          else "Gerät antwortet nicht auf SNMPv3")

    def _discover(self):
        self.engine_id, self.boots, self.engine_time = b"", 0, 0
        self._exchange(_pdu(PDU_GET, 0, b""), secured=False)
        if not self.engine_id:
            raise SnmpV3Error("unknown_engine", "Gerät liefert keine Engine-ID")
        self._auth_key = localized_key(self.hash, self._auth_pass, self.engine_id)
        self._priv_key = (self._auth_key if self._priv_pass == self._auth_pass
                          else localized_key(self.hash, self._priv_pass, self.engine_id))[:16]

    def request(self, pdu_type, varbinds):
        """varbinds: fertig kodierte Variable-Bindings. Liefert den Inhalt der Antwort-PDU oder wirft SnmpV3Error."""
        if not self.engine_id:
            self._discover()
        for attempt in range(2):
            request_id = int.from_bytes(os.urandom(3), "big")
            tag, pdu = self._exchange(_pdu(pdu_type, request_id, varbinds), secured=True)
            if tag == PDU_REPORT:
                code, message = _report_reason(pdu)
                # Einmal wiederholen: mit der Gerätezeit aus dem Report bzw. mit neu ermittelter Engine-ID
                if attempt == 0 and code in ("time_window", "unknown_engine"):
                    if code == "unknown_engine":
                        self._discover()
                    continue
                raise SnmpV3Error(code, message)
            try:
                if tag == PDU_RESPONSE and read_int(pdu, 0)[0] == request_id:
                    return pdu
            except ValueError:
                pass
            raise SnmpV3Error("protocol", "Ungültige SNMPv3-Antwort")


def _pdu(pdu_type, request_id, varbinds):
    return tlv(pdu_type, integer(request_id) + integer(0) + integer(0) + tlv(0x30, varbinds))


def _report_reason(pdu):
    try:
        off = 0
        for _ in range(3):
            _, off = read_int(pdu, off)
        _, binds, _, _ = read_tlv(pdu, off, 0x30)
        _, bind, _, _ = read_tlv(binds, 0, 0x30)
        _, oid, _, _ = read_tlv(bind, 0, 0x06)
        if oid.startswith(USM_STATS) and len(oid) > len(USM_STATS):
            return REPORTS.get(oid[len(USM_STATS)], ("protocol", "SNMPv3-Anfrage vom Gerät abgelehnt"))
    except ValueError:
        pass
    return "protocol", "SNMPv3-Anfrage vom Gerät abgelehnt"

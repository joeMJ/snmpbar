#!/usr/bin/env python3
"""Tests für SNMPv3 gegen einen kleinen Testagenten auf 127.0.0.1. Aufruf: python3 -B tests/test_snmp_v3.py"""
import hashlib
import hmac
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

LINUX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "linux")
sys.path.insert(0, LINUX)
import snmp_backend as backend  # noqa: E402
import snmp_v3  # noqa: E402
from snmp_v3 import SnmpV3Error, SnmpV3Session, integer, read_int, read_tlv, tlv  # noqa: E402

ENGINE = bytes.fromhex("80000a3c04aabbccddeeff")
BOOTS, TIME = 7, 5000
IF, IFX = "1.3.6.1.2.1.2.2.1", "1.3.6.1.2.1.31.1.1.1"
WB = backend.LANCOM_WAN_BYTES
STATUS_ACCESS = "1.3.6.1.4.1.2356.11.1"
MIB = {
    "1.3.6.1.2.1.1.3.0": (0x43, 8640000), f"{IF}.2.65": (0x04, b"XDSL-1"), f"{IF}.8.65": (0x02, 1),
    f"{IFX}.1.65": (0x04, b"XDSL-1"), f"{IFX}.6.65": (0x46, 2 ** 40), f"{IFX}.10.65": (0x46, 2 ** 39),
    # Lancom Status/WAN/Byte-Transport: Spalte 1 Code, 3 empfangen, 4 gesendet (Counter32)
    f"{WB}.1.257": (0x02, 257), f"{WB}.1.529": (0x02, 529), f"{WB}.1.4097": (0x02, 4097),
    f"{WB}.3.257": (0x41, 0), f"{WB}.3.529": (0x41, 3000), f"{WB}.3.4097": (0x41, 50),
    f"{WB}.4.257": (0x41, 0), f"{WB}.4.529": (0x41, 700), f"{WB}.4.4097": (0x41, 60),
}


def key_of(oid):
    return tuple(int(p) for p in oid.split("."))


class Agent(threading.Thread):
    """Eigenständige Gegenstelle: prüft Nutzer, Prüfsumme, Zeitfenster und Entschlüsselung wie ein echtes Gerät."""

    def __init__(self, auth="auth-kennwort-1", priv="priv-kennwort-2", hash_name="sha256", mac_len=24, view="1.3.6.1",
                 tamper=False, plain=False):
        super().__init__(daemon=True)
        self.hash_name, self.mac_len, self.view, self.tamper, self.plain = hash_name, mac_len, view, tamper, plain
        self.auth_key, self.priv_key = self.derive(auth), self.derive(priv)[:16]
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.seen, self.versions = [], []
        self.start()

    def derive(self, password):
        h = hashlib.new(self.hash_name)
        data = password.encode()
        for i in range(0, 1048576, 64):
            h.update(bytes(data[(i + j) % len(data)] for j in range(64)))
        ku = h.digest()
        return hashlib.new(self.hash_name, ku + ENGINE + ku).digest()

    def aes(self, boots, etime, salt):
        return Cipher(algorithms.AES(self.priv_key), modes.CFB(struct.pack(">II", boots, etime) + salt))

    def run(self):
        while True:
            try:
                raw, addr = self.sock.recvfrom(65535)
            except OSError:
                return
            self.seen.append(raw)
            self.sock.sendto(self.answer(raw), addr)

    def answer(self, raw):
        _, msg, _, _ = read_tlv(raw, 0, 0x30)
        version, o = read_int(msg, 0)
        self.versions.append(version)
        _, head, _, o = read_tlv(msg, o)
        msg_id, _ = read_int(head, 0)
        flags = read_tlv(head, read_int(head, read_int(head, 0)[1])[1])[1][0]
        _, usm_raw, _, o = read_tlv(msg, o)
        _, usm, _, _ = read_tlv(usm_raw, 0)
        _, engine, _, u = read_tlv(usm, 0)
        boots, u = read_int(usm, u)
        etime, u = read_int(usm, u)
        _, user, _, u = read_tlv(usm, u)
        _, mac, _, u = read_tlv(usm, u)
        _, salt, _, _ = read_tlv(usm, u)
        _, data, _, _ = read_tlv(msg, o)

        def report(n, secured=False):
            bind = tlv(0x30, tlv(0x06, snmp_v3.USM_STATS + bytes([n, 0])) + tlv(0x41, b"\x01"))
            return self.build(msg_id, tlv(0xA8, integer(0) * 3 + tlv(0x30, bind)), 1 if secured else 0, n != 4)
        if engine != ENGINE:
            return report(4)
        if user != b"snmpbar":
            return report(3)
        if flags & 3 != 3:
            return report(1)
        blank = raw.replace(mac, bytes(len(mac)), 1)
        if not hmac.compare_digest(hmac.new(self.auth_key, blank, self.hash_name).digest()[:self.mac_len], mac):
            return report(5)
        if boots != BOOTS or abs(etime - TIME) > 150:
            return report(2, True)
        dec = self.aes(boots, etime, salt).decryptor()
        try:
            _, scoped, _, _ = read_tlv(dec.update(data) + dec.finalize(), 0, 0x30)
            o = read_tlv(scoped, read_tlv(scoped, 0, 4)[3], 4)[3]
            tag, pdu, _, _ = read_tlv(scoped, o)
        except ValueError:
            return report(6)
        rid, o = read_int(pdu, 0)
        _, binds, _, _ = read_tlv(pdu, read_int(pdu, read_int(pdu, o)[1])[1], 0x30)
        out, o = b"", 0
        mib = {k: v for k, v in MIB.items() if k.startswith(self.view)}
        while o < len(binds):
            _, bind, _, o = read_tlv(binds, o)
            oid = backend.decode_oid(read_tlv(bind, 0)[1])
            if tag == 0xA1:
                oid = next((k for k in sorted(mib, key=key_of) if key_of(k) > key_of(oid)), oid + ".0")
            t, v = mib.get(oid, (0x81 if tag == 0xA0 else 0x82, b""))
            if isinstance(v, int):
                v = v.to_bytes(v.bit_length() // 8 + 1, "big")
            out += tlv(0x30, tlv(0x06, backend.encode_oid(oid)) + tlv(t, v))
        resp = self.build(msg_id, tlv(0xA2, integer(rid) + integer(0) * 2 + tlv(0x30, out)), 0 if self.plain else 3)
        return resp[:-1] + bytes([resp[-1] ^ 1]) if self.tamper else resp

    def build(self, msg_id, pdu, flags, show_time=False):
        boots, etime = (BOOTS, TIME) if flags or show_time else (0, 0)
        scoped, salt = tlv(0x30, tlv(4, ENGINE) + tlv(4, b"") + pdu), b""
        if flags & 2:
            salt = os.urandom(8)
            enc = self.aes(boots, etime, salt).encryptor()
            scoped = tlv(4, enc.update(scoped) + enc.finalize())

        def message(mac):
            usm = tlv(0x30, tlv(4, ENGINE) + integer(boots) + integer(etime)
                      + tlv(4, b"snmpbar" if flags else b"") + tlv(4, mac) + tlv(4, salt))
            head = tlv(0x30, integer(msg_id) + integer(65507) + tlv(4, bytes([flags])) + integer(3))
            return tlv(0x30, integer(3) + head + tlv(4, usm) + scoped)
        if not flags:
            return message(b"")
        return message(hmac.new(self.auth_key, message(bytes(self.mac_len)), self.hash_name).digest()[:self.mac_len])


class V3Test(unittest.TestCase):
    def session(self, agent, user="snmpbar", auth="auth-kennwort-1", priv="priv-kennwort-2", **kw):
        s = SnmpV3Session("127.0.0.1", user, auth, priv, timeout=0.4, port=agent.port, **kw)
        self.addCleanup(s.close)
        self.addCleanup(agent.sock.close)
        return s

    def get(self, session, *oids):
        return backend.snmp_get_multiple("x", session, oids, version=3, timeout=0.4)

    def code(self, session):
        with self.assertRaises(SnmpV3Error) as cm:
            self.get(session, "1.3.6.1.2.1.1.3.0")
        return cm.exception.code

    def test_key_derivation_rfc3414_a3(self):
        engine = bytes.fromhex("000000000000000000000002")
        self.assertEqual(snmp_v3.localized_key("md5", "maplesyrup", engine).hex(), "526f5eed9fcce26f8964c2930787d82b")
        self.assertEqual(snmp_v3.localized_key("sha1", "maplesyrup", engine).hex(),
                         "6695febc9288e36282235fc7151f128497b38f3f")

    def test_get_and_time_sync(self):
        s = self.session(Agent())
        v = self.get(s, "1.3.6.1.2.1.1.3.0", f"{IFX}.6.65", f"{IFX}.6.99")
        self.assertEqual(v, {"1.3.6.1.2.1.1.3.0": 8640000, f"{IFX}.6.65": 2 ** 40})
        self.assertEqual((s.boots, s.engine_time), (BOOTS, TIME))

    def test_all_hashes(self):
        for proto, (name, length) in snmp_v3.AUTH_PROTOCOLS.items():
            s = self.session(Agent(hash_name=name, mac_len=length), auth_proto=proto)
            self.assertEqual(len(self.get(s, "1.3.6.1.2.1.1.3.0")), 1, proto)

    def test_same_password_for_both(self):
        s = self.session(Agent(priv="auth-kennwort-1"), priv="")
        self.assertTrue(self.get(s, "1.3.6.1.2.1.1.3.0"))

    def test_walk_stops_at_subtree_end(self):
        s = self.session(Agent())
        self.assertEqual(backend.snmp_walk("x", s, f"{IF}.2", version=3), {f"{IF}.2.65": "XDSL-1"})
        self.assertEqual(backend.snmp_walk("x", s, f"{IFX}.10", version=3), {f"{IFX}.10.65": 2 ** 39})

    def test_reasons(self):
        self.assertEqual(self.code(self.session(Agent(), user="falsch")), "unknown_user")
        self.assertEqual(self.code(self.session(Agent(), auth="falsch-falsch")), "wrong_auth")
        self.assertEqual(self.code(self.session(Agent(), priv="falsch-falsch")), "wrong_priv")

    def test_rejects_tampered_and_unprotected_answers(self):
        self.assertEqual(self.code(self.session(Agent(tamper=True))), "unreachable")
        self.assertEqual(self.code(self.session(Agent(plain=True))), "unreachable")

    def test_config_errors(self):
        for args in (("", "x"), ("u", "")):
            with self.assertRaises(SnmpV3Error) as cm:
                SnmpV3Session("127.0.0.1", *args)
            self.assertEqual(cm.exception.code, "config")

    def poll(self, agent, **conn):
        original = snmp_v3.SnmpV3Session.__init__

        def on_port(self_, *a, **kw):
            kw.update(port=agent.port)
            original(self_, *a, **kw)
        snmp_v3.SnmpV3Session.__init__ = on_port
        cache, backend.CACHE_FILE = backend.CACHE_FILE, conn.pop("cache", os.devnull)
        try:
            # Name statt 127.0.0.1, denn diese Adresse behandelt snmpbar als lokalen Rechner
            return backend.poll_connections([{"id": "t", "host": "router.test", "version": "v3", "v3_user": "snmpbar",
                                              "interfaces": conn.pop("interfaces", [{"index": 65}]), **conn}],
                                            enable_reputation=False)
        finally:
            snmp_v3.SnmpV3Session.__init__ = original
            backend.CACHE_FILE = cache

    def test_poll(self):
        agent = Agent(priv="auth-kennwort-1")
        real = socket.getaddrinfo
        socket.getaddrinfo = lambda h, p, **k: real("127.0.0.1", p, **k)
        try:
            good = self.poll(agent, v3_auth_pass="auth-kennwort-1")["connections"][0]
            bad = self.poll(agent, v3_auth_pass="falsch-falsch")["connections"][0]
            none = self.poll(agent)["connections"][0]
            limited = self.poll(Agent(priv="auth-kennwort-1", view="1.3.6.1.4"), v3_auth_pass="auth-kennwort-1")["connections"][0]
        finally:
            socket.getaddrinfo = real
        self.assertTrue(good["is_online"])
        self.assertEqual((good["error"], good["uptime_str"]), ("", "1 Tag, 00:00 Std."))
        self.assertTrue(good["interfaces"][0]["is_up"])
        self.assertFalse(bad["is_online"])
        self.assertIn("Kennwort", bad["error"])
        self.assertIn("Kennwort fehlt", none["error"])
        self.assertEqual(limited["error"], backend.NO_READ_ACCESS)
        self.assertEqual(set(agent.versions), {3}, "nie auf v1/v2c zurückfallen")
        self.assertFalse(any(b"public" in raw or b"kennwort" in raw for raw in agent.seen))

    def test_lancom_status_access(self):
        """Nur die eingebaute Ansicht Status-Access, Zähler aus Status/WAN/Byte-Transport."""
        self.assertEqual([backend.lancom_iface_kind(c) for c in (529, 4097, 2049)], ["xdsl", "mobile", "other"])
        self.assertEqual(backend.lancom_code("lancom-529"), 529)
        self.assertIsNone(backend.lancom_code(65))
        agent = Agent(priv="auth-kennwort-1", view=STATUS_ACCESS)
        found = backend._walk_interfaces("x", self.session(agent, priv="auth-kennwort-1"), 3)
        self.assertEqual(found["status"], "ok")
        self.assertEqual([(i["index"], i["is_up"]) for i in found["discovered_interfaces"]],
                         [("lancom-257", False), ("lancom-529", True), ("lancom-4097", True)])
        real = socket.getaddrinfo
        socket.getaddrinfo = lambda h, p, **k: real("127.0.0.1", p, **k)
        cache = os.path.join(tempfile.mkdtemp(), "state.json")
        try:
            ifaces = [{"index": "lancom-529"}, {"index": "lancom-257"}]
            with open(cache, "w") as f:   # vorheriger Stand kurz vor dem Überlauf des Counter32
                json.dump({"timestamp": time.time() - 2.0, "counters": {"t:lancom-529": {"in": 2 ** 32 - 1000, "out": 200}}}, f)
            r = self.poll(agent, v3_auth_pass="auth-kennwort-1", interfaces=ifaces, cache=cache)["connections"][0]
            old = self.poll(agent, v3_auth_pass="auth-kennwort-1")["connections"][0]
        finally:
            socket.getaddrinfo = real
        self.assertEqual(r["error"], "")
        self.assertTrue(r["is_online"])
        up, idle = r["interfaces"]
        self.assertTrue(up["is_up"])
        self.assertFalse(idle["is_up"])
        self.assertAlmostEqual(up["rx_bps"], 4000 * 8 / 2.0, delta=400)   # 1000 bis zum Überlauf + 3000
        self.assertAlmostEqual(up["tx_bps"], 500 * 8 / 2.0, delta=50)
        self.assertEqual(old["error"], backend.NO_READ_ACCESS, "alter ifIndex unter Status-Access: klare Meldung")

    def test_command_line_reports_error_without_secret(self):
        p = subprocess.run([sys.executable, "-B", os.path.join(LINUX, "snmp_backend.py"), "--walk", "192.0.2.1", "v3"],
                           input=json.dumps({"v3_user": "snmpbar"}), capture_output=True, text=True, timeout=20)
        self.assertEqual(json.loads(p.stdout)["status"], "error")

    def test_v2c_packet_unchanged(self):
        pkt = backend.build_snmp_packet(1, "public", 0xA0, 1, ["1.3.6.1.2.1.1.3.0"])
        self.assertEqual(pkt.hex(), "302902010104067075626c6963a01c020400000001020100020100300e300c06082b060102010103000500")


if __name__ == "__main__":
    unittest.main()

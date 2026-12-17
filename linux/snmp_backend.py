#!/usr/bin/env python3
"""
snmp_backend.py - Multi-Connection SNMP-Metrik-Poller & Discovery-Engine für snmpbar.
Unterstützt:
- Polling mehrerer Verbindungen (Connections) parallel
- Discovery via --walk <host> <version> (Zugangsdaten per stdin-JSON)
- SNMPv3 (authPriv) über snmp_v3.py, ohne Rückfall auf v1/v2c
- 64-Bit High-Capacity Counters & mathematische Aggregation pro Verbindung
"""

import sys
import os
import json
import time
import socket
import struct
import ipaddress
import urllib.request
import subprocess
import shutil

from snmp_v3 import SnmpV3Error, SnmpV3Session

# Versionsnummern wie im SNMP-Paketkopf. Ab v2c gibt es 64-Bit-Zähler.
SNMP_VERSIONS = {"v1": 0, "v2c": 1, "v3": 3}

NO_READ_ACCESS = "Anmeldung gültig, aber keine Werte für die gewählten Schnittstellen – Schnittstellen neu suchen"
NO_TABLES = "Anmeldung gültig, aber weder Schnittstellentabelle noch Lancom-Statusbaum lesbar (Leserecht fehlt am Gerät)"

# Lancom mit der eingebauten Lese-Ansicht „Status-Access“ (Statusbaum 1.3.6.1.4.1.2356.11.1):
# Bytezähler der WAN-Schnittstellen aus Status/WAN/Byte-Transport,
# Spalte 3 empfangen, Spalte 4 gesendet (Counter32), Zeilenindex = Schnittstellen-Code.
LANCOM_WAN_BYTES = "1.3.6.1.4.1.2356.11.1.4.1.1"
LANCOM_INDEX_PREFIX = "lancom-"

def lancom_code(idx):
    """Schnittstellen-Code aus einem Index der Form 'lancom-<Code>', sonst None (normaler ifIndex)."""
    s = str(idx)
    if s.startswith(LANCOM_INDEX_PREFIX) and s[len(LANCOM_INDEX_PREFIX):].isdigit():
        return int(s[len(LANCOM_INDEX_PREFIX):])
    return None

def lancom_iface_kind(code):
    """Art aus dem Code: 0x02xx xDSL, 0x1xxx Mobilfunk, sonst andere (z. B. 0x801: DSL-Kanal eines Ethernet-/Glasfaser-WAN)."""
    if code & 0xff00 == 0x0200:
        return "xdsl"
    if code & 0xf000 == 0x1000:
        return "mobile"
    return "other"

def lancom_wan_counters(values):
    """Zeilen aus einem Walk über LANCOM_WAN_BYTES: [{code, kind, rx, tx, active}] (active: Bytes gezählt)."""
    rows = {}
    for oid, val in values.items():
        if not oid.startswith(LANCOM_WAN_BYTES + "."):
            continue
        col, _, idx = oid[len(LANCOM_WAN_BYTES) + 1:].partition(".")
        if not idx.isdigit():
            continue
        row = rows.setdefault(int(idx), [0, 0])
        n = val if isinstance(val, int) else 0
        if col == "3":
            row[0] = n
        elif col == "4":
            row[1] = n
    return [{"code": code, "kind": lancom_iface_kind(code), "rx": rx, "tx": tx, "active": rx > 0 or tx > 0}
            for code, (rx, tx) in sorted(rows.items())]

def discover_lancom_interfaces(host, community, version):
    labels = {"xdsl": ("xDSL", "network-wired-symbolic"), "mobile": ("Mobilfunk", "network-cellular-signal-excellent-symbolic"),
              "other": ("WAN", "network-transmit-receive-symbolic")}
    result = []
    for row in lancom_wan_counters(snmp_walk(host, community, LANCOM_WAN_BYTES, version=version, max_reps=200)):
        label, icon = labels[row["kind"]]
        name = f"{label} {row['code']}"
        result.append({"index": f"{LANCOM_INDEX_PREFIX}{row['code']}", "name": name, "descr": "", "alias": "",
                       "display_name": f"{name} (Lancom Byte-Transport{', mit Verkehr' if row['active'] else ', ohne Verkehr'})",
                       "is_up": row["active"], "speed_mbps": 0, "suggested_icon": icon})
    return result

CACHE_FILE = "/dev/shm/snmpbar_state.json"
REPUTATION_CACHE_FILE = "/dev/shm/snmpbar_reputation_cache.json"
SPEEDTEST_CACHE_FILE = "/dev/shm/snmpbar_speedtest.json"
ORB_CACHE_FILE = "/dev/shm/snmpbar_orb_cache.json"

# --- ASN.1 / BER Encoding & Decoding ---

def encode_length(length):
    if length < 0x80:
        return bytes([length])
    bs = []
    while length > 0:
        bs.append(length & 0xff)
        length >>= 8
    bs.reverse()
    return bytes([0x80 | len(bs)]) + bytes(bs)

def decode_length(data, offset):
    b = data[offset]
    offset += 1
    if b < 0x80:
        return b, offset
    num_bytes = b & 0x7f
    val = 0
    for _ in range(num_bytes):
        val = (val << 8) | data[offset]
        offset += 1
    return val, offset

def encode_oid(oid_str):
    parts = [int(p) for p in oid_str.strip('.').split('.')]
    if len(parts) < 2:
        return b''
    res = [40 * parts[0] + parts[1]]
    for p in parts[2:]:
        vlq = []
        if p == 0:
            vlq = [0]
        else:
            val = p
            vlq.append(val & 0x7f)
            val >>= 7
            while val > 0:
                vlq.append((val & 0x7f) | 0x80)
                val >>= 7
            vlq.reverse()
        res.extend(vlq)
    return bytes(res)

def decode_oid(data):
    if not data:
        return ""
    first = data[0]
    parts = [str(first // 40), str(first % 40)]
    i = 1
    while i < len(data):
        val = 0
        while i < len(data):
            b = data[i]
            i += 1
            val = (val << 7) | (b & 0x7f)
            if not (b & 0x80):
                break
        parts.append(str(val))
    return ".".join(parts)

def encode_varbinds(oids):
    vb_bytes = b""
    for oid_str in oids:
        oid_raw = encode_oid(oid_str)
        oid_tlv = bytes([0x06]) + encode_length(len(oid_raw)) + oid_raw
        null_tlv = bytes([0x05, 0x00])
        varbind = bytes([0x30]) + encode_length(len(oid_tlv) + len(null_tlv)) + oid_tlv + null_tlv
        vb_bytes += varbind
    return vb_bytes

def build_snmp_packet(version, community, pdu_type, req_id, oids):
    vb_bytes = encode_varbinds(oids)
    varbind_list = bytes([0x30]) + encode_length(len(vb_bytes)) + vb_bytes
    
    req_id_bytes = struct.pack(">I", req_id)
    req_id_tlv = bytes([0x02, len(req_id_bytes)]) + req_id_bytes
    err_stat_tlv = bytes([0x02, 0x01, 0x00])
    err_idx_tlv = bytes([0x02, 0x01, 0x00])
    
    pdu_content = req_id_tlv + err_stat_tlv + err_idx_tlv + varbind_list
    pdu = bytes([pdu_type]) + encode_length(len(pdu_content)) + pdu_content
    
    ver_tlv = bytes([0x02, 0x01, version])
    comm_bytes = community.encode('utf-8')
    comm_tlv = bytes([0x04, len(comm_bytes)]) + comm_bytes
    
    msg_content = ver_tlv + comm_tlv + pdu
    return bytes([0x30]) + encode_length(len(msg_content)) + msg_content

def parse_tlv(data, offset=0):
    tag = data[offset]
    offset += 1
    length, offset = decode_length(data, offset)
    val_bytes = data[offset:offset+length]
    offset += length
    return tag, length, val_bytes, offset

def parse_snmp_response(data):
    try:
        tag, _, seq_val, _ = parse_tlv(data, 0)
        off = 0
        tag, _, _, off = parse_tlv(seq_val, off)
        tag, _, _, off = parse_tlv(seq_val, off)
        pdu_tag, _, pdu_val, off = parse_tlv(seq_val, off)
        return parse_pdu(pdu_val)
    except Exception:
        return {}

def parse_pdu(pdu_val):
    """Werte einer Antwort-PDU (für alle Versionen gleich) als {OID: Wert}."""
    try:
        p_off = 0
        _, _, _, p_off = parse_tlv(pdu_val, p_off)
        _, _, err_status, p_off = parse_tlv(pdu_val, p_off)
        if int.from_bytes(err_status, 'big') != 0:
            return {}
        _, _, _, p_off = parse_tlv(pdu_val, p_off)
        
        _, _, vb_list, p_off = parse_tlv(pdu_val, p_off)
        v_off = 0
        res = {}
        while v_off < len(vb_list):
            _, _, vb, v_off = parse_tlv(vb_list, v_off)
            b_off = 0
            oid_tag, _, oid_raw, b_off = parse_tlv(vb, b_off)
            val_tag, _, val_raw, b_off = parse_tlv(vb, b_off)
            
            # noSuchObject / noSuchInstance / endOfMibView: Wert gibt es nicht bzw. Leserecht fehlt
            if val_tag in (0x80, 0x81, 0x82):
                continue
            oid = decode_oid(oid_raw)
            if val_tag == 0x02:
                val = int.from_bytes(val_raw, 'big', signed=True)
            elif val_tag in (0x41, 0x42, 0x43, 0x46):
                val = int.from_bytes(val_raw, 'big', signed=False)
            elif val_tag == 0x04:
                try:
                    val = val_raw.decode('utf-8', errors='replace').strip()
                except:
                    val = val_raw.hex()
            elif val_tag == 0x06:
                val = decode_oid(val_raw)
            else:
                val = val_raw
            res[oid] = val
        return res
    except Exception:
        return {}

def open_credentials(host, version, data):
    """Zugang für snmp_get_multiple/snmp_walk: Community (v1/v2c) oder SNMPv3-Sitzung. Wirft SnmpV3Error."""
    if version != 3:
        return data.get("community", "public")
    return SnmpV3Session(host, data.get("v3_user", ""), data.get("v3_auth_pass", ""),
                         data.get("v3_priv_pass", ""), data.get("v3_auth_proto") or "SHA256")

def snmp_get_multiple(host, community, oids, version=1, timeout=2.0):
    """community: Community-String oder bei version=3 eine SnmpV3Session (Fehler als SnmpV3Error)."""
    if version == 3:
        community.timeout = timeout
        return parse_pdu(community.request(0xa0, encode_varbinds(oids)))
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    req_id = int(time.time() * 1000) & 0x7FFFFFFF
    pkt = build_snmp_packet(version, community, 0xa0, req_id, oids)
    try:
        s.sendto(pkt, (host, 161))
        resp, _ = s.recvfrom(65535)
        return parse_snmp_response(resp)
    except Exception:
        return {}
    finally:
        s.close()

def snmp_walk(host, community, root_oid, version=1, max_reps=500, timeout=2.0):
    if version == 3:
        return snmp_walk_v3(community, root_oid, max_reps, timeout)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    current_oid = root_oid
    req_id = 1000
    results = {}
    
    for _ in range(max_reps):
        req_id += 1
        pkt = build_snmp_packet(version, community, 0xa1, req_id, [current_oid])
        try:
            s.sendto(pkt, (host, 161))
            resp, _ = s.recvfrom(65535)
            parsed = parse_snmp_response(resp)
            if not parsed:
                break
            next_oid, val = next(iter(parsed.items()))
            if not next_oid.startswith(root_oid.strip('.')):
                break
            results[next_oid] = val
            current_oid = next_oid
        except Exception:
            break
            
    s.close()
    return results

def snmp_walk_v3(session, root_oid, max_reps, timeout):
    session.timeout = timeout
    root = root_oid.strip(".")
    current_oid, results = root, {}
    for _ in range(max_reps):
        parsed = parse_pdu(session.request(0xa1, encode_varbinds([current_oid])))
        if not parsed:
            break
        next_oid, val = next(iter(parsed.items()))
        if not next_oid.startswith(root + ".") or next_oid in results:
            break
        results[next_oid] = val
        current_oid = next_oid
    return results

# --- Formatierungs-Funktionen (A: Ultra-kompakt, B: Kompakte IT-Norm, C: Schlankes Vollformat) ---

FIG_SPACE = "\u2007"

def format_rate(bits_per_sec, style="full"):
    try:
        bps = float(bits_per_sec)
    except (ValueError, TypeError):
        bps = 0.0
    if bps < 0:
        bps = 0.0

    if bps >= 1_000_000_000_000:
        val = f"{bps / 1_000_000_000_000:5.1f}".replace(" ", FIG_SPACE)
        unit = "T" if style == "compact" else ("Tb" if style == "short" else "Tbit")
    elif bps >= 1_000_000_000:
        val = f"{bps / 1_000_000_000:5.1f}".replace(" ", FIG_SPACE)
        unit = "G" if style == "compact" else ("Gb" if style == "short" else "Gbit")
    elif bps >= 1_000_000:
        val = f"{bps / 1_000_000:5.1f}".replace(" ", FIG_SPACE)
        unit = "M" if style == "compact" else ("Mb" if style == "short" else "Mbit")
    elif bps >= 1_000:
        val = f"{bps / 1_000:5.1f}".replace(" ", FIG_SPACE)
        unit = "k" if style == "compact" else ("kb" if style == "short" else "kbit")
    else:
        val = f"{bps:5.1f}".replace(" ", FIG_SPACE)
        unit = "b" if style == "compact" else (FIG_SPACE + "b" if style == "short" else FIG_SPACE + "bit")
    return f"{val} {unit}"

def format_bytes_rate(bytes_per_sec, style="full"):
    try:
        Bps = float(bytes_per_sec)
    except (ValueError, TypeError):
        Bps = 0.0
    if Bps < 0:
        Bps = 0.0

    if Bps >= 1_099_511_627_776:
        val = f"{Bps / 1_099_511_627_776:5.1f}".replace(" ", FIG_SPACE)
        unit = "T" if style == "compact" else "TB"
    elif Bps >= 1_073_741_824:
        val = f"{Bps / 1_073_741_824:5.1f}".replace(" ", FIG_SPACE)
        unit = "G" if style == "compact" else "GB"
    elif Bps >= 1_048_576:
        val = f"{Bps / 1_048_576:5.1f}".replace(" ", FIG_SPACE)
        unit = "M" if style == "compact" else "MB"
    elif Bps >= 1024:
        val = f"{Bps / 1024:5.1f}".replace(" ", FIG_SPACE)
        unit = "K" if style == "compact" else "KB"
    else:
        val = f"{Bps:5.1f}".replace(" ", FIG_SPACE)
        unit = "B" if style == "compact" else (FIG_SPACE + "B")
    return f"{val} {unit}"

def format_uptime(timeticks):
    try:
        tt = int(timeticks)
    except (ValueError, TypeError):
        return ""
    if tt <= 0:
        return ""
    total_sec = tt // 100
    days = total_sec // 86400
    rem = total_sec % 86400
    hours = rem // 3600
    mins = (rem % 3600) // 60

    if days >= 2:
        return f"{days} Tagen, {hours:02d}:{mins:02d} Std."
    elif days == 1:
        return f"1 Tag, {hours:02d}:{mins:02d} Std."
    elif hours >= 1:
        return f"{hours:02d}:{mins:02d} Std."
    else:
        return f"{mins} Min."

def format_lancom_duration(dur_str):
    try:
        dur_str = str(dur_str).strip()
        if "D" in dur_str:
            days_part, time_part = dur_str.split("D")
            days = int(days_part.strip())
            parts = time_part.strip().split(":")
            hours = int(parts[0])
            mins = int(parts[1]) if len(parts) > 1 else 0
        elif ":" in dur_str:
            days = 0
            parts = dur_str.split(":")
            hours = int(parts[0])
            mins = int(parts[1]) if len(parts) > 1 else 0
        else:
            return dur_str
            
        if days >= 2:
            return f"seit {days} Tagen, {hours:02d}:{mins:02d} Std."
        elif days == 1:
            return f"seit 1 Tag, {hours:02d}:{mins:02d} Std."
        elif hours >= 1:
            return f"seit {hours:02d}:{mins:02d} Std."
        else:
            return f"seit {mins} Min."
    except Exception:
        return str(dur_str)

# --- IP-Klassifizierung & LANCOM WAN / QoS Peer-Details ---

def classify_ip(ip_str):
    if not ip_str:
        return {"ip": "", "is_cgnat": False, "type": ""}
    try:
        ip = ipaddress.ip_address(ip_str)
        if ip in ipaddress.ip_network("100.64.0.0/10"):
            return {"ip": ip_str, "is_cgnat": True, "type": "CGNAT (RFC 6598)"}
        elif ip.is_private:
            return {"ip": ip_str, "is_cgnat": True, "type": "CGNAT (Carrier-Private)"}
        elif ip.is_global:
            return {"ip": ip_str, "is_cgnat": False, "type": "Public IPv4"}
        return {"ip": ip_str, "is_cgnat": False, "type": "Other"}
    except Exception:
        return {"ip": ip_str, "is_cgnat": False, "type": ""}

def check_ip_reputation(ip, apivoid_key=""):
    """
    Prüft eine öffentliche IPv4-Adresse auf bekannte Bedrohungen, Botnetze und Missbrauch.
    Priorität:
    1. Wenn apivoid_key vorhanden: Abfrage von APIVoid (alle 80 Engines)
    2. Sonst (kostenlos & ohne Key): Multi-Engine Prüfung via:
       - Blocklist.de (Fail2ban, SSH/FTP-Angreifer, Brute-Force Bots)
       - StopForumSpam (Automatisierte Web-, Formular- und Spambots)
       - DroneBL (Botnet-Drones, kompromittierte IoT-Hosts, IRC/DDoS-Bots)
       - Spamhaus ZEN / XBL (Exploits, Trojaner, Botnet C2)
       - Barracuda Reputation (Malware & Angriffe)
    Ergebnisse werden für 4 Stunden im RAM-Cache (/dev/shm) gepuffert.
    """
    if not ip:
        return {"is_clean": True, "threats": [], "summary": "", "cached": False}
    try:
        addr = ipaddress.ip_address(ip)
        if addr.is_private or addr.is_loopback or addr in ipaddress.ip_network("100.64.0.0/10"):
            return {"is_clean": True, "threats": [], "summary": "Private / CGNAT IP", "cached": True}
    except Exception:
        return {"is_clean": True, "threats": [], "summary": "", "cached": False}

    rep_cache = {}
    if os.path.exists(REPUTATION_CACHE_FILE):
        try:
            with open(REPUTATION_CACHE_FILE, "r") as f:
                rep_cache = json.load(f)
        except Exception:
            rep_cache = {}

    now = time.time()
    if ip in rep_cache:
        entry = rep_cache[ip]
        if now - entry.get("timestamp", 0) < 14400: # 4 Stunden gültig
            return entry

    threats = []
    engines_checked = []

    # 1. APIVoid (falls Key konfiguriert)
    if apivoid_key:
        try:
            url = "https://api.apivoid.com/v2/ip-reputation"
            req = urllib.request.Request(
                url,
                data=json.dumps({"ip": ip}).encode("utf-8"),
                headers={"Content-Type": "application/json", "X-API-Key": apivoid_key, "User-Agent": "snmpbar/1.0"},
                method="POST"
            )
            with urllib.request.urlopen(req, timeout=4.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                bl = data.get("blacklists", {})
                detections = bl.get("detections", 0)
                engines_count = bl.get("engines_count", 0)
                if detections > 0:
                    threats.append(f"APIVoid ({detections}/{engines_count} Treffer)")
                engines_checked.append("APIVoid")
        except Exception:
            pass

    # 2. Wenn kein APIVoid Key oder APIVoid fehlgeschlagen: Die 5 Bot- & Abuse-Dienste prüfen
    if not threats:
        # A. Blocklist.de (Fail2ban, SSH/FTP-Angreifer, Brute-Force Bots)
        try:
            url = f"https://api.blocklist.de/api.php?ip={ip}&format=json"
            req = urllib.request.Request(url, headers={"User-Agent": "snmpbar/1.0"})
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                bdata = json.loads(resp.read().decode("utf-8"))
                attacks = bdata.get("attacks", 0)
                reports = bdata.get("reports", 0)
                if attacks > 0 or reports > 0:
                    threats.append(f"Blocklist.de ({attacks} Angriffe / {reports} Reports)")
                engines_checked.append("Blocklist.de")
        except Exception:
            pass

        # B. StopForumSpam (Automatisierte Web- & Spambots)
        try:
            url = f"https://api.stopforumspam.org/api?ip={ip}&json"
            req = urllib.request.Request(url, headers={"User-Agent": "snmpbar/1.0"})
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                sdata = json.loads(resp.read().decode("utf-8"))
                if sdata.get("ip", {}).get("appears") == 1:
                    freq = sdata.get("ip", {}).get("frequency", 1)
                    threats.append(f"StopForumSpam (Bot gemeldet, {freq}x)")
                engines_checked.append("StopForumSpam")
        except Exception:
            pass

        # C. DroneBL (Botnet-Drones, kompromittierte Hosts, IRC/DDoS-Bots)
        try:
            rev = ".".join(reversed(ip.split(".")))
            res = socket.gethostbyname(f"{rev}.dnsbl.dronebl.org")
            if res and res != "127.0.0.1" and not res.startswith("127.255.255."):
                threats.append("DroneBL (Botnet-Drone)")
            engines_checked.append("DroneBL")
        except socket.gaierror:
            engines_checked.append("DroneBL")
        except Exception:
            pass

        # D. Spamhaus (Exploits, Botnets, XBL / SBL)
        # sbl-xbl.spamhaus.org enthält SBL und XBL (Trojaner, Botnets, Exploits),
        # schließt jedoch die PBL (127.0.0.10/11 - normale dynamische ISP-Endkunden-IPs) bewusst aus.
        try:
            rev = ".".join(reversed(ip.split(".")))
            res = socket.gethostbyname(f"{rev}.sbl-xbl.spamhaus.org")
            if res:
                if res in ("127.0.0.4", "127.0.0.5", "127.0.0.6", "127.0.0.7"):
                    threats.append("Spamhaus XBL (Botnet/Trojan C2)")
                elif res == "127.0.0.2":
                    threats.append("Spamhaus SBL (Spamquelle)")
                elif res == "127.0.0.3":
                    threats.append("Spamhaus CSS (Schneeschuh-Spam)")
                elif not res.startswith("127.255.255.") and res not in ("127.0.0.10", "127.0.0.11", "127.0.0.1"):
                    threats.append(f"Spamhaus ({res})")
            engines_checked.append("Spamhaus")
        except socket.gaierror:
            engines_checked.append("Spamhaus")
        except Exception:
            pass

        # E. Barracuda (Angriffe & Malware)
        try:
            rev = ".".join(reversed(ip.split(".")))
            res = socket.gethostbyname(f"{rev}.b.barracudacentral.org")
            if res and res != "127.0.0.1" and not res.startswith("127.255.255."):
                threats.append("Barracuda (Malware/Angriffe)")
            engines_checked.append("Barracuda")
        except socket.gaierror:
            engines_checked.append("Barracuda")
        except Exception:
            pass

    is_clean = (len(threats) == 0)
    summary = "Sauber (Keine Bot-/Blacklist-Meldungen)" if is_clean else f"Gelistet: {', '.join(threats)}"

    result = {
        "ip": ip,
        "is_clean": is_clean,
        "threats": threats,
        "engines_checked": engines_checked,
        "summary": summary,
        "timestamp": now
    }

    rep_cache[ip] = result
    try:
        with open(REPUTATION_CACHE_FILE, "w") as f:
            json.dump(rep_cache, f)
    except Exception:
        pass

    return result

def run_speedtest():
    """
    Führt einen manuellen Speedtest über das Ookla Speedtest CLI oder speedtest-cli aus.
    Ergebnis wird strukturiert als JSON zurückgegeben und im Cache abgelegt.
    """
    local_bin = os.path.expanduser("~/.local/bin/speedtest")
    speedtest_bin = None
    is_ookla = False

    if os.path.exists(local_bin) and os.access(local_bin, os.X_OK):
        speedtest_bin = local_bin
        is_ookla = True
    elif shutil.which("speedtest"):
        speedtest_bin = shutil.which("speedtest")
        is_ookla = True
    elif shutil.which("speedtest-cli"):
        speedtest_bin = shutil.which("speedtest-cli")
        is_ookla = False

    if not speedtest_bin:
        return {
            "status": "error",
            "message": "Weder 'speedtest' (Ookla) noch 'speedtest-cli' gefunden. Bitte './install_speedtest.sh' im Terminal ausführen."
        }

    try:
        if is_ookla:
            cmd = [speedtest_bin, "--format=json", "--accept-license", "--accept-gdpr"]
        else:
            cmd = [speedtest_bin, "--json"]

        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=90)
        if proc.returncode != 0:
            return {"status": "error", "message": f"Speedtest-Fehler (Code {proc.returncode}): {proc.stderr.strip()}"}

        data = json.loads(proc.stdout)
        now = time.time()

        if is_ookla:
            ping = float(data.get("ping", {}).get("latency", 0.0))
            jitter = float(data.get("ping", {}).get("jitter", 0.0))
            # Ookla liefert Bytes/sec in "bandwidth"
            dl_bw = float(data.get("download", {}).get("bandwidth", 0.0))
            ul_bw = float(data.get("upload", {}).get("bandwidth", 0.0))
            dl_mbps = (dl_bw * 8.0) / 1_000_000.0
            ul_mbps = (ul_bw * 8.0) / 1_000_000.0
            isp = data.get("isp", "")
            server = data.get("server", {}).get("name", "")
            server_loc = data.get("server", {}).get("location", "")
            server_str = f"{server} ({server_loc})" if server_loc else server
            result_url = data.get("result", {}).get("url", "")
        else:
            ping = float(data.get("ping", 0.0))
            jitter = 0.0
            dl_mbps = float(data.get("download", 0.0)) / 1_000_000.0
            ul_mbps = float(data.get("upload", 0.0)) / 1_000_000.0
            isp = data.get("client", {}).get("isp", "")
            server = data.get("server", {}).get("sponsor", "")
            server_loc = data.get("server", {}).get("name", "")
            server_str = f"{server} ({server_loc})" if server_loc else server
            result_url = data.get("share", "")

        res = {
            "status": "ok",
            "timestamp": now,
            "download_mbps": round(dl_mbps, 1),
            "upload_mbps": round(ul_mbps, 1),
            "ping_ms": round(ping, 1),
            "jitter_ms": round(jitter, 1),
            "isp": isp,
            "server": server_str,
            "result_url": result_url,
            "cli_type": "Ookla CLI" if is_ookla else "speedtest-cli"
        }

        try:
            with open(SPEEDTEST_CACHE_FILE, "w") as f:
                json.dump(res, f)
        except Exception:
            pass

        return res
    except subprocess.TimeoutExpired:
        return {"status": "error", "message": "Speedtest-Timeout nach 90 Sekunden."}
    except Exception as e:
        return {"status": "error", "message": str(e)}

# --- ORB Cloud Integration (orb.net) ---

def extract_orb_metrics(dev, timespan="24h"):
    raw = dev.get("raw_summary") or dev.get("summary") or {}
    orb_scores = raw.get("orb_scores") or []

    timespan_map = {
        "24h": 86400000,
        "1h": 3600000,
        "5m": 300000,
        "1m": 60000
    }
    target_duration = timespan_map.get(timespan, 86400000)

    score_source = None
    if isinstance(orb_scores, list):
        for s in orb_scores:
            if s.get("duration_ms") == target_duration:
                score_source = s
                break
        if not score_source and orb_scores:
            score_source = orb_scores[-1]

    if not score_source and isinstance(raw.get("orb_score"), dict):
        score_source = raw["orb_score"]

    score = None
    resp = None
    reliab = None
    speed = None

    if score_source:
        score = score_source.get("display")
        if score is None and isinstance(score_source.get("score"), (int, float)):
            v = score_source["score"]
            score = round(v if v > 1 else v * 100)

        comps = score_source.get("components") or {}
        r_comp = comps.get("responsiveness_score") or {}
        resp = r_comp.get("display")
        if resp is None and isinstance(r_comp.get("score"), (int, float)):
            rv = r_comp["score"]
            resp = round(rv if rv > 1 else rv * 100)

        rel_comp = comps.get("reliability_score") or {}
        reliab = rel_comp.get("display")
        if reliab is None and isinstance(rel_comp.get("score"), (int, float)):
            relv = rel_comp["score"]
            reliab = round(relv if relv > 1 else relv * 100)

        b_comp = comps.get("bandwidth_score") or comps.get("speed_score") or {}
        speed = b_comp.get("display")
        if speed is None and isinstance(b_comp.get("score"), (int, float)):
            bv = b_comp["score"]
            speed = round(bv if bv > 1 else bv * 100)

    tags = raw.get("tags") or {}
    geoip = tags.get("geoip") or {}
    isp = geoip.get("isp_name") or raw.get("isp") or dev.get("isp") or ""
    city = geoip.get("city") or ""
    country = geoip.get("country_code") or ""
    location = f"{city}, {country}".strip(", ") if (city or country) else (raw.get("location") or dev.get("location") or "")

    return {
        "orb_id": dev.get("orb_id", ""),
        "name": dev.get("name", ""),
        "is_connected": bool(dev.get("is_connected", 0) == 1),
        "timespan": timespan,
        "score": score,
        "responsiveness": resp,
        "reliability": reliab,
        "speed": speed,
        "isp": isp,
        "location": location,
        "raw_summary": raw
    }

def extract_orb_bandwidth(dev):
    """Extrahiert Bandbreite (Mbit/s) und Latenz aus einer ORB-Zusammenfassung (nur nach explizitem Speedtest)."""
    raw = dev.get("raw_summary") or dev.get("summary") or {}
    orb_scores = raw.get("orb_scores") or []

    bw_source = None
    if isinstance(orb_scores, list):
        for dur in [60000, 300000, 3600000, 86400000]:
            for s in orb_scores:
                if s.get("duration_ms") == dur:
                    comps = s.get("components") or {}
                    b_sub = (comps.get("bandwidth_score") or {}).get("components") or {}
                    if "download_bandwidth_kbps" in b_sub:
                        bw_source = s
                        break
            if bw_source:
                break
        if not bw_source and orb_scores:
            bw_source = orb_scores[0]

    dl_mbps, ul_mbps, ping_ms = None, None, None
    if bw_source:
        comps = bw_source.get("components") or {}
        b_sub = (comps.get("bandwidth_score") or {}).get("components") or {}
        dl_obj = b_sub.get("download_bandwidth_kbps") or {}
        if "value" in dl_obj and dl_obj["value"] is not None:
            dl_mbps = round(dl_obj["value"] / 1000.0, 1)

        ul_obj = b_sub.get("upload_bandwidth_kbps") or {}
        if "value" in ul_obj and ul_obj["value"] is not None:
            ul_mbps = round(ul_obj["value"] / 1000.0, 1)

        r_sub = (comps.get("responsiveness_score") or {}).get("components") or {}
        lag_obj = r_sub.get("internet_lag_us") or {}
        if "value" in lag_obj and lag_obj["value"] is not None:
            ping_ms = round(lag_obj["value"] / 1000.0, 1)

    return dl_mbps, ul_mbps, ping_ms

def fetch_orb_data(orb_token, force=False, timespan="24h"):
    if not orb_token:
        return {}

    now = time.time()
    # 1. Cache-Prüfung (60 Sekunden TTL)
    if not force and os.path.exists(ORB_CACHE_FILE):
        try:
            mtime = os.path.getmtime(ORB_CACHE_FILE)
            if now - mtime < 60:
                with open(ORB_CACHE_FILE, "r") as f:
                    cached = json.load(f)
                first_item = next(iter(cached.values()), None)
                if first_item and first_item.get("timespan") != timespan and first_item.get("raw_summary"):
                    updated = {}
                    for k, v in cached.items():
                        updated[k] = extract_orb_metrics(v, timespan=timespan)
                    return updated
                return cached
        except Exception:
            pass

    headers = {
        "Authorization": f"Bearer {orb_token}",
        "User-Agent": "snmpbar/1.0",
        "Accept": "application/json"
    }

    try:
        # Organisation ermitteln
        req_org = urllib.request.Request("https://panel.orb.net/api/v2/organizations", headers=headers)
        with urllib.request.urlopen(req_org, timeout=4.0) as resp:
            orgs = json.loads(resp.read().decode("utf-8"))

        if not orgs or not isinstance(orgs, list):
            return {}

        org_id = orgs[0].get("organization_id") or orgs[0].get("id")
        if not org_id:
            return {}

        # Geräte der Organisation abrufen
        dev_url = f"https://panel.orb.net/api/v2/organization/{org_id}/devices"
        req_dev = urllib.request.Request(dev_url, headers=headers)
        with urllib.request.urlopen(req_dev, timeout=4.0) as resp:
            devices = json.loads(resp.read().decode("utf-8"))

        device_map = {}
        for dev in devices:
            orb_info = extract_orb_metrics(dev, timespan=timespan)
            orb_id = dev.get("orb_id") or dev.get("id") or ""
            name = dev.get("name") or ""
            if orb_id:
                device_map[orb_id] = orb_info
            if name:
                device_map[name] = orb_info
                device_map[name.lower()] = orb_info
                base_name = name.split("(")[0].strip().lower()
                device_map[base_name] = orb_info

        try:
            with open(ORB_CACHE_FILE, "w") as f:
                json.dump(device_map, f)
        except Exception:
            pass

        return device_map
    except Exception:
        # Fallback auf Cache, falls Netzwerkfehler
        try:
            if os.path.exists(ORB_CACHE_FILE):
                with open(ORB_CACHE_FILE, "r") as f:
                    return json.load(f)
        except Exception:
            pass
        return {}

def fetch_orb_devices_list(orb_token, force=True):
    if not orb_token:
        return []
    data = fetch_orb_data(orb_token, force=force)
    seen_ids = set()
    res = []
    for k, v in data.items():
        oid = v.get("orb_id")
        name = v.get("name")
        if oid and name and oid not in seen_ids:
            seen_ids.add(oid)
            res.append({
                "id": oid,
                "name": name,
                "is_connected": bool(v.get("is_connected", False))
            })
    res.sort(key=lambda x: x["name"].lower())
    return res

def trigger_orb_speedtest(token, target_sensor):
    if not token or not target_sensor:
        return {"status": "error", "message": "Token oder Sensor fehlt"}

    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": "snmpbar/1.0",
        "Accept": "application/json"
    }

    orb_id = target_sensor
    if not (len(target_sensor) == 28 and target_sensor.isalnum()):
        data = fetch_orb_data(token, force=False)
        matched = data.get(target_sensor) or data.get(target_sensor.lower()) or data.get(target_sensor.split("(")[0].strip().lower())
        if matched and matched.get("orb_id"):
            orb_id = matched["orb_id"]
        else:
            data = fetch_orb_data(token, force=True)
            matched = data.get(target_sensor) or data.get(target_sensor.lower()) or data.get(target_sensor.split("(")[0].strip().lower())
            if matched and matched.get("orb_id"):
                orb_id = matched["orb_id"]

    if not orb_id:
        return {"status": "error", "message": f"ORB-Sensor '{target_sensor}' nicht gefunden"}

    url = f"https://panel.orb.net/api/v2/device/{orb_id}/trigger-speedtest/top"
    try:
        req = urllib.request.Request(url, method="POST", headers=headers)
        with urllib.request.urlopen(req, timeout=8.0) as resp:
            if resp.status not in (200, 201, 202):
                return {"status": "error", "message": f"HTTP {resp.status} beim Starten"}
    except Exception as e:
        return {"status": "error", "message": f"Fehler beim Starten: {e}"}

    time.sleep(5)
    for _ in range(5):
        time.sleep(3)
        try:
            fresh_data = fetch_orb_data(token, force=True)
            for k, v in fresh_data.items():
                if v.get("orb_id") == orb_id:
                    dl, ul, ping = extract_orb_bandwidth(v)
                    if dl is not None:
                        return {
                            "status": "ok",
                            "orb_id": orb_id,
                            "name": v.get("name"),
                            "download_mbps": dl,
                            "upload_mbps": ul,
                            "ping_ms": ping,
                            "timestamp": round(time.time())
                        }
        except Exception:
            pass

    fresh_data = fetch_orb_data(token, force=True)
    for k, v in fresh_data.items():
        if v.get("orb_id") == orb_id:
            dl, ul, ping = extract_orb_bandwidth(v)
            return {
                "status": "ok",
                "orb_id": orb_id,
                "name": v.get("name"),
                "download_mbps": dl,
                "upload_mbps": ul,
                "ping_ms": ping,
                "timestamp": round(time.time())
            }

    return {"status": "ok", "orb_id": orb_id, "timestamp": round(time.time())}

def fetch_lancom_peer_details(host, community, version=1):
    peers = {}
    # 1. Active Table: Laufzeiten (1.3.6.1.4.1.2356.11.1.17.1)
    try:
        t17 = snmp_walk(host, community, "1.3.6.1.4.1.2356.11.1.17.1", version=version, max_reps=30, timeout=0.8)
        cols17 = {}
        p17 = "1.3.6.1.4.1.2356.11.1.17.1."
        for oid, val in t17.items():
            if oid.startswith(p17):
                parts = oid[len(p17):].split(".", 1)
                if len(parts) == 2:
                    c, rk = int(parts[0]), parts[1]
                    cols17.setdefault(rk, {})[c] = val
        for rk, row in cols17.items():
            p_name = row.get(2)
            dur = row.get(5)
            if p_name and dur:
                name_str = str(p_name).upper()
                peers.setdefault(name_str, {})["uptime"] = format_lancom_duration(str(dur))
    except Exception:
        pass

    # 2. WAN IP Table (1.3.6.1.4.1.2356.11.1.4.13.1.1)
    try:
        t13 = snmp_walk(host, community, "1.3.6.1.4.1.2356.11.1.4.13.1.1", version=version, max_reps=50, timeout=0.8)
        p13 = "1.3.6.1.4.1.2356.11.1.4.13.1.1."
        for oid, val in t13.items():
            if oid.startswith(p13):
                parts = oid[len(p13):].split(".")
                col = int(parts[0])
                peer_bytes = bytes([int(x) for x in parts[2:]])
                p_name = peer_bytes.decode("utf-8", errors="ignore").upper()
                entry = peers.setdefault(p_name, {})
                if col == 3 and isinstance(val, bytes) and len(val) == 4:
                    ip_str = ".".join(str(b) for b in val)
                    cl = classify_ip(ip_str)
                    entry["ip"] = ip_str
                    entry["is_cgnat"] = cl["is_cgnat"]
                    entry["ip_type"] = cl["type"]
                elif col in (6, 7) and isinstance(val, bytes) and len(val) == 4:
                    dns = ".".join(str(b) for b in val)
                    if dns != "0.0.0.0":
                        entry.setdefault("dns", []).append(dns)
    except Exception:
        pass

    # 3. QoS / Shaper Table (1.3.6.1.4.1.2356.11.1.4.46.1)
    try:
        t46 = snmp_walk(host, community, "1.3.6.1.4.1.2356.11.1.4.46.1", version=version, max_reps=50, timeout=0.8)
        p46 = "1.3.6.1.4.1.2356.11.1.4.46.1."
        for oid, val in t46.items():
            if oid.startswith(p46):
                parts = oid[len(p46):].split(".")
                col = int(parts[0])
                peer_bytes = bytes([int(x) for x in parts[2:]])
                p_name = peer_bytes.decode("utf-8", errors="ignore").upper()
                entry = peers.setdefault(p_name, {})
                if col == 2: entry["max_tx_kbit"] = val
                elif col == 3: entry["max_rx_kbit"] = val
                elif col == 8: entry["shaper_tx_kbit"] = val
                elif col == 9: entry["shaper_rx_kbit"] = val
    except Exception:
        pass

    return peers

# --- Lokale Schnittstellen-Erfassung (Linux /proc/net/dev) ---

def read_local_proc_net_dev():
    res = {}
    try:
        with open("/proc/net/dev", "r") as f:
            lines = f.readlines()
        for line in lines[2:]:
            if ":" not in line:
                continue
            iface_name, rest = line.split(":", 1)
            iface_name = iface_name.strip()
            parts = rest.split()
            rx_bytes = int(parts[0])
            tx_bytes = int(parts[8])
            res[iface_name] = {"rx_bytes": rx_bytes, "tx_bytes": tx_bytes}
    except Exception:
        pass
    return res

def get_local_uptime():
    try:
        with open("/proc/uptime", "r") as f:
            seconds = float(f.readline().split()[0])
            ticks = int(seconds * 100)
            return ticks, format_uptime(ticks)
    except Exception:
        return 0, ""

def discover_local_interfaces():
    devs = []
    base = '/sys/class/net'
    if not os.path.exists(base):
        return []
    for name in sorted(os.listdir(base)):
        if name == 'lo':
            continue
        oper = 'unknown'
        try:
            with open(f'{base}/{name}/operstate') as f:
                oper = f.read().strip()
        except: pass
        
        speed = 0
        try:
            with open(f'{base}/{name}/speed') as f:
                speed = int(f.read().strip())
        except: pass

        icon = 'network-wired-symbolic'
        label = name
        if name.startswith('wl') or 'wlan' in name or 'wifi' in name:
            icon = 'network-wireless-symbolic'
            label = f"WLAN ({name})"
        elif name.startswith('ww') or 'wwan' in name or 'lte' in name or '5g' in name:
            icon = 'network-cellular-signal-excellent-symbolic'
            label = f"5G ({name})"
        elif name.startswith('en') or name.startswith('eth'):
            icon = 'network-wired-symbolic'
            label = f"Ethernet ({name})"
        elif name.startswith('tun') or name.startswith('wg'):
            icon = 'network-vpn-symbolic'
            label = f"VPN ({name})"

        devs.append({
            'index': name,
            'name': label,
            'descr': f'Lokale Schnittstelle {name}',
            'alias': name,
            'display_name': label,
            'is_up': (oper == 'up'),
            'speed_mbps': float(speed) if speed > 0 else 0.0,
            'suggested_icon': icon
        })
    return devs

# --- Discovery (SNMP Walk) ---

def discover_interfaces(host, credentials, version_str="v2c"):
    if str(host).lower() in ["localhost", "local", "127.0.0.1"]:
        return {"status": "ok", "host": host, "discovered_interfaces": discover_local_interfaces()}

    version = SNMP_VERSIONS.get(version_str, 1)
    try:
        community = open_credentials(host, version, credentials)
        return _walk_interfaces(host, community, version)
    except SnmpV3Error as e:
        return {"status": "error", "host": host, "message": e.message}

def _walk_interfaces(host, community, version):
    descrs = snmp_walk(host, community, "1.3.6.1.2.1.2.2.1.2", version=version)
    names = snmp_walk(host, community, "1.3.6.1.2.1.31.1.1.1.1", version=version)
    aliases = snmp_walk(host, community, "1.3.6.1.2.1.31.1.1.1.18", version=version)
    oper_status = snmp_walk(host, community, "1.3.6.1.2.1.2.2.1.8", version=version)
    admin_status = snmp_walk(host, community, "1.3.6.1.2.1.2.2.1.7", version=version)
    speeds = snmp_walk(host, community, "1.3.6.1.2.1.2.2.1.5", version=version)
    
    if not descrs:
        # Kein Leserecht auf die Standard-Schnittstellentabelle (Lancom mit „Status-Access“): Statusbaum nehmen.
        lancom = discover_lancom_interfaces(host, community, version)
        if lancom:
            return {"status": "ok", "host": host, "discovered_interfaces": lancom}
        if version == 3:
            return {"status": "error", "host": host, "message": NO_TABLES}

    ifaces = {}
    for oid, descr in descrs.items():
        idx = int(oid.split('.')[-1])
        op = oper_status.get(f"1.3.6.1.2.1.2.2.1.8.{idx}", 2)
        adm = admin_status.get(f"1.3.6.1.2.1.2.2.1.7.{idx}", 1)
        ifaces[idx] = {
            "index": idx,
            "descr": str(descr),
            "name": str(names.get(f"1.3.6.1.2.1.31.1.1.1.1.{idx}", descr)),
            "alias": str(aliases.get(f"1.3.6.1.2.1.31.1.1.1.18.{idx}", "")),
            "is_up": (op == 1),
            "speed_mbps": round((speeds.get(f"1.3.6.1.2.1.2.2.1.5.{idx}", 0) or 0) / 1_000_000, 1)
        }
        
    result = []
    for idx, iface in sorted(ifaces.items()):
        name_lower = iface["name"].lower()
        descr_lower = iface["descr"].lower()
        
        icon = "network-wired-symbolic"
        if any(k in name_lower or k in descr_lower for k in ["wwan", "5g", "lte", "mobil"]):
            icon = "network-cellular-signal-excellent-symbolic"
        elif any(k in name_lower or k in descr_lower for k in ["dsl", "ppp", "wan"]):
            icon = "network-wired-symbolic"
        elif any(k in name_lower or k in descr_lower for k in ["pon", "fiber", "glas"]):
            icon = "network-transmit-receive-symbolic"
        elif "wlan" in name_lower or "wifi" in name_lower:
            icon = "network-wireless-symbolic"
            
        display_label = iface["alias"] if iface["alias"] else iface["name"]
        if iface["descr"] and iface["descr"] != iface["name"]:
            display_label = f"{display_label} ({iface['descr']})"
            
        result.append({
            "index": idx,
            "name": iface["name"],
            "descr": iface["descr"],
            "alias": iface["alias"],
            "display_name": display_label,
            "is_up": iface["is_up"],
            "speed_mbps": iface["speed_mbps"],
            "suggested_icon": icon
        })
        
    return {"status": "ok", "host": host, "discovered_interfaces": result}

# --- Multi-Connection Polling Logic ---

def poll_connections(connections, enable_reputation=True, apivoid_key="", orb_token="", orb_timespan="24h"):
    now = time.time()
    
    prev_state = {}
    if os.path.exists(CACHE_FILE):
        try:
            with open(CACHE_FILE, "r") as f:
                prev_state = json.load(f)
        except Exception:
            prev_state = {}
            
    prev_time = prev_state.get("timestamp", 0)
    dt = now - prev_time if prev_time > 0 else 0
    current_state_cache = {"timestamp": now, "counters": {}}
    
    has_orb_targets = any(conn.get("orb_name", "").strip() for conn in connections)
    orb_devices = {}
    if orb_token and has_orb_targets:
        try:
            orb_devices = fetch_orb_data(orb_token, timespan=orb_timespan)
        except Exception:
            orb_devices = {}

    conn_results = []
    
    for conn in connections:
        conn_id = conn.get("id", "conn_1")
        conn_name = conn.get("name", "Gateway")
        agg_name = conn.get("aggregated_name", "Load-Balancer Gesamt")
        host = conn.get("host", "192.0.2.1")
        version = SNMP_VERSIONS.get(conn.get("version", "v2c"), 1)
        conn_error = ""
        ifaces = conn.get("interfaces", [])
        
        is_local = str(host).lower() in ["localhost", "local", "127.0.0.1"] or conn.get("is_local") or conn.get("type") == "local"

        total_rx_bps = 0.0
        total_tx_bps = 0.0
        total_rx_bytes_sec = 0.0
        total_tx_bytes_sec = 0.0
        iface_results = []

        if is_local:
            local_ticks, local_uptime_str = get_local_uptime()
            local_devs = read_local_proc_net_dev()
            is_online = True
            uptime_ticks = local_ticks
            uptime_str = local_uptime_str

            for iface in ifaces:
                idx = str(iface.get("index", iface.get("id", "")))
                dev_name = idx if idx in local_devs else str(iface.get("alias") or iface.get("id") or iface.get("name") or "").strip()
                if dev_name not in local_devs:
                    for d in local_devs:
                        if d in dev_name or dev_name in d or d in str(iface.get("name", "")) or d in str(iface.get("index", "")):
                            dev_name = d
                            break

                cache_key = f"{conn_id}:{idx}"
                is_up = False
                oper_path = f"/sys/class/net/{dev_name}/operstate"
                if os.path.exists(oper_path):
                    try:
                        with open(oper_path) as f:
                            is_up = (f.read().strip() == "up")
                    except: pass

                speed_mbps = 0.0
                speed_path = f"/sys/class/net/{dev_name}/speed"
                if os.path.exists(speed_path):
                    try:
                        with open(speed_path) as f:
                            s = int(f.read().strip())
                            if s > 0: speed_mbps = float(s)
                    except: pass

                in_raw = None
                out_raw = None
                if dev_name in local_devs:
                    in_raw = local_devs[dev_name]["rx_bytes"]
                    out_raw = local_devs[dev_name]["tx_bytes"]

                rx_bps = 0.0
                tx_bps = 0.0
                rx_bytes_sec = 0.0
                tx_bytes_sec = 0.0

                if in_raw is not None and out_raw is not None:
                    current_state_cache["counters"][cache_key] = {"in": in_raw, "out": out_raw}
                    if 0.5 <= dt <= 60.0 and cache_key in prev_state.get("counters", {}):
                        prev_in = prev_state["counters"][cache_key]["in"]
                        prev_out = prev_state["counters"][cache_key]["out"]
                        d_in = (in_raw - prev_in) & 0xFFFFFFFFFFFFFFFF
                        d_out = (out_raw - prev_out) & 0xFFFFFFFFFFFFFFFF
                        rx_bytes_sec = d_in / dt
                        tx_bytes_sec = d_out / dt
                        rx_bps = rx_bytes_sec * 8.0
                        tx_bps = tx_bytes_sec * 8.0

                if rx_bps > 50 or tx_bps > 50:
                    is_up = True

                if is_up or rx_bps > 0 or tx_bps > 0:
                    total_rx_bps += rx_bps
                    total_tx_bps += tx_bps
                    total_rx_bytes_sec += rx_bytes_sec
                    total_tx_bytes_sec += tx_bytes_sec

                iface_results.append({
                    "id": iface.get("id", str(idx)),
                    "name": iface.get("name", f"Interface {idx}"),
                    "index": idx,
                    "icon": iface.get("icon", "network-wired-symbolic"),
                    "show_graph": iface.get("show_graph", True),
                    "is_up": is_up,
                    "status_str": "Online" if is_up else "Offline",
                    "uptime_str": f"seit {uptime_str}" if (is_up and uptime_str) else "",
                    "external_ip": "",
                    "is_cgnat": False,
                    "ip_type": "Lokal",
                    "dns_servers": [],
                    "sync_rx_kbit": round(speed_mbps * 1000) if speed_mbps > 0 else 0,
                    "sync_tx_kbit": round(speed_mbps * 1000) if speed_mbps > 0 else 0,
                    "sync_formatted": f"Sync: {speed_mbps:.1f} Mbit" if speed_mbps > 0 else "",
                    "qos_rx_kbit": 0,
                    "qos_tx_kbit": 0,
                    "qos_formatted": "",
                    "speed_mbps": speed_mbps,
                    "rx_bps": round(rx_bps),
                    "tx_bps": round(tx_bps),
                    "rx_formatted": format_rate(rx_bps, "full"),
                    "tx_formatted": format_rate(tx_bps, "full"),
                    "rx_bytes_formatted": format_bytes_rate(rx_bytes_sec, "full"),
                    "tx_bytes_formatted": format_bytes_rate(tx_bytes_sec, "full"),
                    "rx_compact": format_rate(rx_bps, "compact"),
                    "tx_compact": format_rate(tx_bps, "compact"),
                    "rx_bytes_compact": format_bytes_rate(rx_bytes_sec, "compact"),
                    "tx_bytes_compact": format_bytes_rate(tx_bytes_sec, "compact"),
                    "rx_short": format_rate(rx_bps, "short"),
                    "tx_short": format_rate(tx_bps, "short"),
                    "rx_bytes_short": format_bytes_rate(rx_bytes_sec, "short"),
                    "tx_bytes_short": format_bytes_rate(tx_bytes_sec, "short")
                })
        else:
            # --- SNMP-basiertes Polling ---
            oids_to_query = ["1.3.6.1.2.1.1.3.0"]
            for iface in ifaces:
                idx = iface["index"]
                code = lancom_code(idx)
                if code is not None:
                    oids_to_query.append(f"{LANCOM_WAN_BYTES}.3.{code}")
                    oids_to_query.append(f"{LANCOM_WAN_BYTES}.4.{code}")
                    continue
                if version >= 1:
                    oids_to_query.append(f"1.3.6.1.2.1.31.1.1.1.6.{idx}")
                    oids_to_query.append(f"1.3.6.1.2.1.31.1.1.1.10.{idx}")
                else:
                    oids_to_query.append(f"1.3.6.1.2.1.2.2.1.10.{idx}")
                    oids_to_query.append(f"1.3.6.1.2.1.2.2.1.16.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.2.2.1.8.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.2.2.1.7.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.2.2.1.9.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.2.2.1.5.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.31.1.1.1.15.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.31.1.1.1.18.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.31.1.1.1.1.{idx}")
                oids_to_query.append(f"1.3.6.1.2.1.2.2.1.2.{idx}")
                
            snmp_data, community = {}, None
            try:
                community = open_credentials(host, version, conn)
                snmp_data = snmp_get_multiple(host, community, oids_to_query, version=version)
                if version == 3 and not snmp_data:
                    conn_error = NO_READ_ACCESS
            except SnmpV3Error as e:
                conn_error = e.message
            is_online = bool(snmp_data)

            uptime_ticks = snmp_data.get("1.3.6.1.2.1.1.3.0")
            uptime_str = format_uptime(uptime_ticks) if uptime_ticks else ""

            # Lancom Verbindungs-Laufzeiten, WAN-IPs & QoS-Shaper abrufen
            lancom_peers = {}
            if is_online:
                lancom_peers = fetch_lancom_peer_details(host, community, version=version)
            if isinstance(community, SnmpV3Session):
                community.close()
            used_peers = set()
        
            for iface in ifaces:
                idx = iface["index"]
                cache_key = f"{conn_id}:{idx}"
                code = lancom_code(idx)
                if code is not None:
                    in_oid = f"{LANCOM_WAN_BYTES}.3.{code}"
                    out_oid = f"{LANCOM_WAN_BYTES}.4.{code}"
                elif version >= 1:
                    in_oid = f"1.3.6.1.2.1.31.1.1.1.6.{idx}"
                    out_oid = f"1.3.6.1.2.1.31.1.1.1.10.{idx}"
                else:
                    in_oid = f"1.3.6.1.2.1.2.2.1.10.{idx}"
                    out_oid = f"1.3.6.1.2.1.2.2.1.16.{idx}"
                status_oid = f"1.3.6.1.2.1.2.2.1.8.{idx}"
                admin_oid = f"1.3.6.1.2.1.2.2.1.7.{idx}"
                
                in_raw = snmp_data.get(in_oid)
                out_raw = snmp_data.get(out_oid)
                oper_raw = snmp_data.get(status_oid, 2)
                admin_raw = snmp_data.get(admin_oid, 1)

                rx_bps = 0.0
                tx_bps = 0.0
                rx_bytes_sec = 0.0
                tx_bytes_sec = 0.0
                
                if in_raw is not None and out_raw is not None:
                    current_state_cache["counters"][cache_key] = {"in": in_raw, "out": out_raw}
                    if 0.5 <= dt <= 60.0 and cache_key in prev_state.get("counters", {}):
                        prev_in = prev_state["counters"][cache_key]["in"]
                        prev_out = prev_state["counters"][cache_key]["out"]
                        mask = 0xFFFFFFFFFFFFFFFF if version >= 1 and code is None else 0xFFFFFFFF
                        d_in = (in_raw - prev_in) & mask
                        d_out = (out_raw - prev_out) & mask
                        rx_bytes_sec = d_in / dt
                        tx_bytes_sec = d_out / dt
                        rx_bps = rx_bytes_sec * 8.0
                        tx_bps = tx_bytes_sec * 8.0

                # Leitungs-Laufzeit, WAN-IP, CGNAT, Sync & QoS ermitteln
                iface_uptime_str = ""
                matched_peer = None
                matched_peer_name = None
                alias_snmp = str(snmp_data.get(f"1.3.6.1.2.1.31.1.1.1.18.{idx}", "")).upper()
                name_snmp = str(snmp_data.get(f"1.3.6.1.2.1.31.1.1.1.1.{idx}", "")).upper()
                descr_snmp = str(snmp_data.get(f"1.3.6.1.2.1.2.2.1.2.{idx}", "")).upper()
                user_name = str(iface.get("name", "")).upper()
                user_id = str(iface.get("id", "")).upper()
                tokens = [alias_snmp, name_snmp, descr_snmp, user_name, user_id]

                # 1. Lancom Peer Match nach Name (nur unvergebene Peers)
                for p_name, p_data in lancom_peers.items():
                    if p_name in used_peers:
                        continue
                    if any(p_name and (p_name in tok or tok in p_name) for tok in tokens if tok):
                        matched_peer = p_data
                        matched_peer_name = p_name
                        break
                
                # Fallback bei Single-Interface Routern mit 1 WAN-Peer (z. B. Router mit nur einer WAN-Verbindung)
                if not matched_peer and len(lancom_peers) == 1 and len(ifaces) == 1:
                    first_k, first_v = next(iter(lancom_peers.items()))
                    if first_k not in used_peers:
                        matched_peer = first_v
                        matched_peer_name = first_k
                elif not matched_peer and "INTERNET" in lancom_peers and "INTERNET" not in used_peers:
                    # "INTERNET" nur zuweisen, wenn Schnittstelle explizit DSL/VDSL/WAN ist (nicht generic Glas/Fiber)
                    if any(k in tok for tok in tokens for k in ["DSL", "VDSL", "INTERNET", "WAN"]):
                        matched_peer = lancom_peers["INTERNET"]
                        matched_peer_name = "INTERNET"

                if matched_peer_name:
                    used_peers.add(matched_peer_name)

                # Online-Erkennung:
                # 1. Standard ifOperStatus == 1 (up) -> Online
                # 2. Reales Datenaufkommen (rx_bps > 50 oder tx_bps > 50) -> Online (z.B. WAN-Bridges wie XDSL-1)
                # 3. Wenn ein zugeordneter aktiver Lancom-Peer mit echter Uptime/IP vorliegt -> Online
                has_active_peer = bool(matched_peer and (matched_peer.get("uptime") or matched_peer.get("ip")))
                # 4. Lancom-Statusbaum: Zeile hat Bytes gezählt (dort gibt es keinen ifOperStatus)
                lancom_active = code is not None and bool(in_raw or out_raw)
                is_up = (oper_raw == 1) or (rx_bps > 50 or tx_bps > 50) or has_active_peer or lancom_active

                ext_ip = ""
                is_cgnat = False
                ip_type = ""
                dns_servers = []
                sync_rx = 0
                sync_tx = 0
                shaper_rx = 0
                shaper_tx = 0
                sync_str = ""
                qos_str = ""

                speed_raw = snmp_data.get(f"1.3.6.1.2.1.2.2.1.5.{idx}", 0) or 0
                high_speed_raw = snmp_data.get(f"1.3.6.1.2.1.31.1.1.1.15.{idx}", 0) or 0
                speed_mbps = float(high_speed_raw) if high_speed_raw > 0 else round(speed_raw / 1_000_000.0, 1)

                if is_up:
                    if matched_peer:
                        iface_uptime_str = matched_peer.get("uptime", "")
                        ext_ip = matched_peer.get("ip", "")
                        is_cgnat = matched_peer.get("is_cgnat", False)
                        ip_type = matched_peer.get("ip_type", "")
                        dns_servers = matched_peer.get("dns", [])
                        sync_rx = matched_peer.get("max_rx_kbit", 0)
                        sync_tx = matched_peer.get("max_tx_kbit", 0)
                        shaper_rx = matched_peer.get("shaper_rx_kbit", 0)
                        shaper_tx = matched_peer.get("shaper_tx_kbit", 0)

                    if sync_rx > 0 and sync_tx > 0:
                        sync_str = f"↓ {sync_rx / 1000.0:.1f} Mbit · ↑ {sync_tx / 1000.0:.1f} Mbit"
                    elif speed_mbps > 0:
                        sync_str = f"Sync: {speed_mbps:.1f} Mbit"

                    if shaper_rx > 0 and shaper_tx > 0:
                        qos_str = f"↓ {shaper_rx / 1000.0:.1f} Mbit · ↑ {shaper_tx / 1000.0:.1f} Mbit"

                    # 2. Standard MIB-2 Fallback via ifLastChange oder sysUpTime
                    if not iface_uptime_str and uptime_ticks:
                        last_chg = snmp_data.get(f"1.3.6.1.2.1.2.2.1.9.{idx}", 0)
                        if last_chg and last_chg > 0 and uptime_ticks > last_chg:
                            diff = uptime_ticks - last_chg
                            iface_uptime_str = f"seit {format_uptime(diff)}"
                        elif uptime_str:
                            iface_uptime_str = f"seit {uptime_str}"
                else:
                    iface_uptime_str = ""
                        
                if is_up or rx_bps > 0 or tx_bps > 0:
                    total_rx_bps += rx_bps
                    total_tx_bps += tx_bps
                    total_rx_bytes_sec += rx_bytes_sec
                    total_tx_bytes_sec += tx_bytes_sec
                    
                rep_data = None
                if is_up and ext_ip and not is_cgnat and enable_reputation:
                    rep_data = check_ip_reputation(ext_ip, apivoid_key)

                iface_results.append({
                    "id": iface.get("id", str(idx)),
                    "name": iface.get("name", f"Interface {idx}"),
                    "index": idx,
                    "icon": iface.get("icon", "network-wired-symbolic"),
                    "show_graph": iface.get("show_graph", True),
                    "is_up": is_up,
                    "status_str": "Online" if is_up else "Offline",
                    "uptime_str": iface_uptime_str,
                    "external_ip": ext_ip,
                    "is_cgnat": is_cgnat,
                    "ip_type": ip_type,
                    "reputation": rep_data,
                    "has_threat": bool(rep_data and not rep_data.get("is_clean", True)),
                    "threat_summary": rep_data.get("summary", "") if rep_data else "",
                    "dns_servers": dns_servers,
                    "sync_rx_kbit": sync_rx,
                    "sync_tx_kbit": sync_tx,
                    "sync_formatted": sync_str,
                    "qos_rx_kbit": shaper_rx,
                    "qos_tx_kbit": shaper_tx,
                    "qos_formatted": qos_str,
                    "speed_mbps": speed_mbps,
                    "rx_bps": round(rx_bps),
                    "tx_bps": round(tx_bps),
                    "rx_formatted": format_rate(rx_bps, "full"),
                    "tx_formatted": format_rate(tx_bps, "full"),
                    "rx_bytes_formatted": format_bytes_rate(rx_bytes_sec, "full"),
                    "tx_bytes_formatted": format_bytes_rate(tx_bytes_sec, "full"),
                    "rx_compact": format_rate(rx_bps, "compact"),
                    "tx_compact": format_rate(tx_bps, "compact"),
                    "rx_bytes_compact": format_bytes_rate(rx_bytes_sec, "compact"),
                    "tx_bytes_compact": format_bytes_rate(tx_bytes_sec, "compact"),
                    "rx_short": format_rate(rx_bps, "short"),
                    "tx_short": format_rate(tx_bps, "short"),
                    "rx_bytes_short": format_bytes_rate(rx_bytes_sec, "short"),
                    "tx_bytes_short": format_bytes_rate(tx_bytes_sec, "short")
                })
            
        show_agg = conn.get("show_aggregated")
        if show_agg is None:
            show_agg = (len(ifaces) > 1)

        conn_orb = None
        orb_name = conn.get("orb_name", "").strip()
        if orb_name and orb_devices:
            target_lower = orb_name.lower()
            if orb_name in orb_devices:
                conn_orb = orb_devices[orb_name]
            elif target_lower in orb_devices:
                conn_orb = orb_devices[target_lower]
            else:
                for k, v in orb_devices.items():
                    if target_lower in k or k in target_lower:
                        conn_orb = v
                        break

        conn_results.append({
            "id": conn_id,
            "name": conn_name,
            "host": host,
            "aggregated_name": agg_name,
            "show_aggregated": show_agg,
            "orb_name": orb_name,
            "orb": conn_orb,
            "is_online": is_online,
            "error": conn_error,
            "uptime_ticks": uptime_ticks,
            "uptime_str": uptime_str,
            "uptime_formatted": f"Online seit {uptime_str}" if uptime_str else "",
            "total": {
                "rx_bps": round(total_rx_bps),
                "tx_bps": round(total_tx_bps),
                "rx_formatted": format_rate(total_rx_bps, "full"),
                "tx_formatted": format_rate(total_tx_bps, "full"),
                "rx_bytes_formatted": format_bytes_rate(total_rx_bytes_sec, "full"),
                "tx_bytes_formatted": format_bytes_rate(total_tx_bytes_sec, "full"),
                "rx_compact": format_rate(total_rx_bps, "compact"),
                "tx_compact": format_rate(total_tx_bps, "compact"),
                "rx_bytes_compact": format_bytes_rate(total_rx_bytes_sec, "compact"),
                "tx_bytes_compact": format_bytes_rate(total_tx_bytes_sec, "compact"),
                "rx_short": format_rate(total_rx_bps, "short"),
                "tx_short": format_rate(total_tx_bps, "short"),
                "rx_bytes_short": format_bytes_rate(total_rx_bytes_sec, "short"),
                "tx_bytes_short": format_bytes_rate(total_tx_bytes_sec, "short")
            },
            "interfaces": iface_results
        })
        
    try:
        with open(CACHE_FILE, "w") as f:
            json.dump(current_state_cache, f)
    except Exception:
        pass
        
    # Letztes Speedtest-Ergebnis einlesen, falls vorhanden
    last_st = None
    if os.path.exists(SPEEDTEST_CACHE_FILE):
        try:
            with open(SPEEDTEST_CACHE_FILE, "r") as f:
                last_st = json.load(f)
        except Exception:
            pass

    # Rückwärtskompatibles Format bereitstellen
    first_conn = conn_results[0] if conn_results else {}
    return {
        "status": "ok" if any(c["is_online"] for c in conn_results) else "offline",
        "timestamp": now,
        "connections": conn_results,
        "last_speedtest": last_st,
        "host": first_conn.get("host", ""),
        "load_balancer": {
            "name": first_conn.get("aggregated_name", "Load-Balancer Gesamt"),
            "total": first_conn.get("total", {}),
            "interfaces": first_conn.get("interfaces", [])
        }
    }

def _read_stdin_secrets():
    """Liest ein JSON-Objekt mit Zugangsdaten von stdin (nie per argv, damit nichts in ps auftaucht)."""
    try:
        data = json.loads(sys.stdin.read() or "{}")
        return data if isinstance(data, dict) else {}
    except (ValueError, OSError):
        return {}


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--speedtest":
        result = run_speedtest()
        print(json.dumps(result, indent=2))
    elif len(sys.argv) > 1 and sys.argv[1] == "--walk":
        # Zugangsdaten kommen ausschliesslich per stdin (JSON), nie per argv (sichtbar in ps).
        # Aufruf: --walk <host> <version>   stdin: {"community": "..."} bzw. für v3
        # {"v3_user": "...", "v3_auth_proto": "SHA256", "v3_auth_pass": "...", "v3_priv_pass": "..."}
        host = sys.argv[2] if len(sys.argv) > 2 else "192.0.2.1"
        ver = sys.argv[3] if len(sys.argv) > 3 else "v2c"
        result = discover_interfaces(host, _read_stdin_secrets(), ver)
        print(json.dumps(result, indent=2))
    elif len(sys.argv) > 1 and sys.argv[1] == "--list-orbs":
        # stdin: {"orb_token": "..."}
        token = _read_stdin_secrets().get("orb_token", "")
        devs = fetch_orb_devices_list(token)
        print(json.dumps(devs, indent=2))
    elif len(sys.argv) > 1 and sys.argv[1] == "--trigger-orb-speedtest":
        # Aufruf: --trigger-orb-speedtest <sensor>   stdin: {"orb_token": "..."}
        token = _read_stdin_secrets().get("orb_token", "")
        sensor = sys.argv[2] if len(sys.argv) > 2 else ""
        result = trigger_orb_speedtest(token, sensor)
        print(json.dumps(result, indent=2))
    elif len(sys.argv) > 1 and sys.argv[1] == "--connections":
        # Aufruf: --connections <enable_rep> <timespan>
        # stdin: {"connections": [{..., "community": "..." bzw. v3_*}], "apivoid_key": "...", "orb_token": "..."}
        enable_rep_str = sys.argv[2] if len(sys.argv) > 2 else "true"
        orb_timespan = sys.argv[3] if len(sys.argv) > 3 else "24h"
        payload = _read_stdin_secrets()
        enable_rep = (enable_rep_str.lower() != "false")
        conns = payload.get("connections", [])
        result = poll_connections(conns, enable_reputation=enable_rep,
                                  apivoid_key=payload.get("apivoid_key", ""),
                                  orb_token=payload.get("orb_token", ""),
                                  orb_timespan=orb_timespan)
        print(json.dumps(result, indent=2))
    else:
        print(json.dumps({"status": "error", "message": "Unbekannter Modus"}))
        sys.exit(2)

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Cairo from 'cairo';
import * as Secrets from './secrets.js';
import { UpdateChecker } from './updater.js';

const MAX_HISTORY = 25;

// OSD auf allen Monitoren: GNOME >= 48 nutzt showAll(), 45–47 show(-1, ...)
function showOsd(iconName, label) {
    const osd = Main.osdWindowManager;
    const icon = Gio.Icon.new_for_string(iconName);
    if (typeof osd.showAll === 'function')
        osd.showAll(icon, label);
    else
        osd.show(-1, icon, label);
}

function getNiceScaleMax(maxVal) {
    if (maxVal <= 0) maxVal = 10000;
    const steps = [
        25000, 50000, 100000, 250000, 500000, 1000000, 2500000, 5000000,
        10000000, 25000000, 50000000, 100000000, 250000000, 500000000, 1000000000, 2500000000, 10000000000
    ];
    for (const s of steps) {
        if (maxVal <= s) return s;
    }
    return Math.ceil(maxVal * 1.2);
}

// Cairo Sparkline Graph mit anpassbarer Breite, Höhe, Hex-Farben und Hover-Abdunklung
const SparklineGraph = GObject.registerClass(
class SparklineGraph extends St.DrawingArea {
    _init(width = 46, height = 20) {
        super._init({
            width,
            height,
            style: 'margin-left: 2px; margin-right: 2px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._rxHistory = [];
        this._txHistory = [];
        this._rxColor = [0.21, 0.52, 0.89, 0.95];
        this._txColor = [0.20, 0.82, 0.48, 0.95];
        this._bgColor = [0, 0, 0, 0.25];
        this._isHovered = false;
        this._hoverDimColor = [0, 0, 0, 0.2];
    }

    setColors(rxHex, txHex, bgHex = null) {
        this._rxColor = this._hexToRgba(rxHex, 0.95);
        this._txColor = this._hexToRgba(txHex, 0.95);
        if (bgHex !== null) {
            this._bgColor = this._hexToRgba(bgHex, 0.25);
        }
        this.queue_repaint();
    }

    setHoverDimColor(dimHex) {
        this._hoverDimColor = this._hexToRgba(dimHex, 0.25);
        this.queue_repaint();
    }

    setHovered(bool) {
        if (this._isHovered !== bool) {
            this._isHovered = bool;
            this.queue_repaint();
        }
    }

    setHistory(rxList, txList) {
        this._rxHistory = [...rxList];
        this._txHistory = [...txList];
        this.queue_repaint();
    }

    _hexToRgba(hex, alpha = 1.0) {
        if (!hex || hex === 'transparent' || hex === 'none') {
            return [0, 0, 0, 0];
        }
        if (!hex.startsWith('#')) {
            return [0.5, 0.5, 0.5, alpha];
        }
        if (hex.length === 9) {
            const r = parseInt(hex.slice(1, 3), 16) / 255.0;
            const g = parseInt(hex.slice(3, 5), 16) / 255.0;
            const b = parseInt(hex.slice(5, 7), 16) / 255.0;
            const a = parseInt(hex.slice(7, 9), 16) / 255.0;
            return [r, g, b, a];
        }
        if (hex.length >= 7) {
            const r = parseInt(hex.slice(1, 3), 16) / 255.0;
            const g = parseInt(hex.slice(3, 5), 16) / 255.0;
            const b = parseInt(hex.slice(5, 7), 16) / 255.0;
            return [r, g, b, alpha];
        }
        return [0.5, 0.5, 0.5, alpha];
    }

    addSample(rx, tx) {
        this._rxHistory.push(rx);
        if (this._rxHistory.length > MAX_HISTORY) this._rxHistory.shift();

        this._txHistory.push(tx);
        if (this._txHistory.length > MAX_HISTORY) this._txHistory.shift();

        this.queue_repaint();
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();

        if (this._bgColor && this._bgColor[3] > 0.001) {
            cr.setSourceRGBA(...this._bgColor);
            cr.rectangle(0, 0, w, h);
            cr.fill();
        }

        if (this._rxHistory.length < 2) {
            cr.$dispose();
            return;
        }

        const maxVal = Math.max(
            ...this._rxHistory,
            ...this._txHistory,
            50000
        );

        const step = w / (MAX_HISTORY - 1);

        // Download
        cr.setLineWidth(1.8);
        cr.setSourceRGBA(...this._rxColor);
        const rxOffset = MAX_HISTORY - this._rxHistory.length;
        for (let i = 0; i < this._rxHistory.length; i++) {
            const x = (rxOffset + i) * step;
            const y = h - (this._rxHistory[i] / maxVal) * (h - 2) - 1;
            if (i === 0) cr.moveTo(x, y);
            else cr.lineTo(x, y);
        }
        cr.stroke();

        // Upload
        cr.setLineWidth(1.4);
        cr.setSourceRGBA(...this._txColor);
        const txOffset = MAX_HISTORY - this._txHistory.length;
        for (let i = 0; i < this._txHistory.length; i++) {
            const x = (txOffset + i) * step;
            const y = h - (this._txHistory[i] / maxVal) * (h - 2) - 1;
            if (i === 0) cr.moveTo(x, y);
            else cr.lineTo(x, y);
        }
        cr.stroke();

        // Hover-Dimming Überlagerung
        if (this._isHovered && this._hoverDimColor && this._hoverDimColor[3] > 0.001) {
            cr.setSourceRGBA(...this._hoverDimColor);
            cr.rectangle(0, 0, w, h);
            cr.fill();
        }

        cr.$dispose();
    }
});

// Großer, skalierter Cairo-Graph für das Hover-Popout-Fenster
const ScaledDetailGraph = GObject.registerClass(
class ScaledDetailGraph extends St.DrawingArea {
    _init(width = 440, height = 95) {
        super._init({
            width: width,
            height: height,
            style: `width: ${width}px; height: ${height}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._history = [];
        this._color = [0.2, 0.5, 0.9, 0.95];
        this._isDark = true;
    }

    setData(history, colorHex, isDark) {
        this._history = [...history];
        this._color = this._hexToRgba(colorHex, 0.95);
        this._isDark = isDark;
        this.queue_repaint();
    }

    _hexToRgba(hex, alpha = 1.0) {
        if (!hex || hex === 'transparent' || hex === 'none') return [0, 0, 0, 0];
        if (!hex.startsWith('#')) return [0.5, 0.5, 0.5, alpha];
        if (hex.length === 9) {
            return [
                parseInt(hex.slice(1, 3), 16) / 255.0,
                parseInt(hex.slice(3, 5), 16) / 255.0,
                parseInt(hex.slice(5, 7), 16) / 255.0,
                parseInt(hex.slice(7, 9), 16) / 255.0,
            ];
        }
        if (hex.length >= 7) {
            return [
                parseInt(hex.slice(1, 3), 16) / 255.0,
                parseInt(hex.slice(3, 5), 16) / 255.0,
                parseInt(hex.slice(5, 7), 16) / 255.0,
                alpha,
            ];
        }
        return [0.5, 0.5, 0.5, alpha];
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();

        // 1. Hintergrund-Box (100% deckend / solide)
        const bgR = this._isDark ? 0.11 : 0.96;
        const bgG = this._isDark ? 0.11 : 0.96;
        const bgB = this._isDark ? 0.11 : 0.97;
        cr.setSourceRGBA(bgR, bgG, bgB, 1.0);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // Subtiler Rahmen
        cr.setLineWidth(1.0);
        cr.setSourceRGBA(this._isDark ? 1.0 : 0.0, this._isDark ? 1.0 : 0.0, this._isDark ? 1.0 : 0.0, this._isDark ? 0.14 : 0.08);
        cr.rectangle(0.5, 0.5, w - 1.0, h - 1.0);
        cr.stroke();

        const plotLeft = 40;
        const plotRight = w - 10;
        const plotTop = 10;
        const plotBottom = h - 18;
        const plotWidth = plotRight - plotLeft;
        const plotHeight = plotBottom - plotTop;

        const maxHist = this._history.length > 0 ? Math.max(...this._history) : 0;
        const scaleMax = getNiceScaleMax(maxHist);

        const gridAlpha = this._isDark ? 0.15 : 0.12;
        const textR = this._isDark ? 0.85 : 0.20;
        const textG = this._isDark ? 0.85 : 0.20;
        const textB = this._isDark ? 0.85 : 0.20;

        // Horizontale Grid-Linien (0%, 50%, 100%)
        cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
        cr.setFontSize(8.5);

        const levels = [
            { ratio: 1.0, val: scaleMax },
            { ratio: 0.5, val: scaleMax * 0.5 },
            { ratio: 0.0, val: 0 },
        ];

        for (const lvl of levels) {
            const y = Math.round(plotBottom - (lvl.ratio * plotHeight)) + 0.5;

            cr.setDash(lvl.ratio === 0 ? [] : [2, 3], 0);
            cr.setLineWidth(0.8);
            cr.setSourceRGBA(textR, textG, textB, gridAlpha);
            cr.moveTo(plotLeft, y);
            cr.lineTo(plotRight, y);
            cr.stroke();

            let lbl = '0';
            if (lvl.val >= 1e9) lbl = `${(lvl.val / 1e9).toFixed(0)}G`;
            else if (lvl.val >= 1e6) lbl = `${(lvl.val / 1e6).toFixed(0)}M`;
            else if (lvl.val >= 1e3) lbl = `${(lvl.val / 1e3).toFixed(0)}k`;

            cr.setSourceRGBA(textR, textG, textB, 0.75);
            cr.moveTo(4, y + 3);
            cr.showText(lbl.padStart(4, ' '));
        }

        // Zeitachsen-Markierungen
        cr.setFontSize(8.0);
        cr.setSourceRGBA(textR, textG, textB, 0.55);
        cr.moveTo(plotLeft, h - 4);
        cr.showText('-60s');
        cr.moveTo(Math.round(plotLeft + plotWidth / 2 - 10), h - 4);
        cr.showText('-30s');
        cr.moveTo(plotRight - 22, h - 4);
        cr.showText('jetzt');

        if (this._history.length < 2) {
            cr.$dispose();
            return;
        }

        const step = plotWidth / (MAX_HISTORY - 1);
        const offset = MAX_HISTORY - this._history.length;

        // Transparente Flächenfüllung
        cr.setSourceRGBA(this._color[0], this._color[1], this._color[2], 0.22);
        let firstX = plotLeft + offset * step;
        let firstY = plotBottom - (this._history[0] / scaleMax) * plotHeight;
        cr.moveTo(firstX, plotBottom);
        cr.lineTo(firstX, firstY);

        for (let i = 1; i < this._history.length; i++) {
            const x = plotLeft + (offset + i) * step;
            const y = plotBottom - (this._history[i] / scaleMax) * plotHeight;
            cr.lineTo(x, y);
        }
        const lastX = plotLeft + (offset + this._history.length - 1) * step;
        cr.lineTo(lastX, plotBottom);
        cr.closePath();
        cr.fill();

        // Haupt-Verlaufslinie
        cr.setDash([], 0);
        cr.setLineWidth(2.0);
        cr.setSourceRGBA(...this._color);
        cr.moveTo(firstX, firstY);
        let lastY = firstY;
        for (let i = 1; i < this._history.length; i++) {
            const x = plotLeft + (offset + i) * step;
            lastY = plotBottom - (this._history[i] / scaleMax) * plotHeight;
            cr.lineTo(x, lastY);
        }
        cr.stroke();

        // Live-Endpunkt hervorheben
        cr.setSourceRGBA(...this._color);
        cr.arc(lastX, lastY, 2.8, 0, 2 * Math.PI);
        cr.fill();

        cr.$dispose();
    }
});

export default class SnmpBarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._timeoutId = null;
        this._isPolling = false;
        this._backendScript = GLib.build_filenamev([this.path, 'snmp_backend.py']);

        // Zugangsdaten liegen im GNOME-Schlüsselbund (dialogfreier Zugriff, siehe secrets.js)
        this._secrets = {};
        this._secretsLocked = false;
        this._secretsLoaded = false;
        this._secretsCheckedAt = 0;
        this._secretsLoading = null;
        this._refreshSecrets();

        // Versionsprüfung (GitHub metadata.json): erste Prüfung kurz nach dem Start, danach alle 6 Stunden
        this._updateChecker = new UpdateChecker(this.metadata.version || 1);
        this._updateStatus = null;
        this._updateCancellable = new Gio.Cancellable();
        this._updateTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._checkForUpdate();
            this._updateTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 6 * 3600, () => {
                this._checkForUpdate();
                return GLib.SOURCE_CONTINUE;
            });
            return GLib.SOURCE_REMOVE;
        });

        this._histories = {};
        this._hoverSidecar = null;
        this._sidecarHideTimeout = null;
        this._isSpeedtesting = false;
        this._speedtestResult = null;
        this._speedtestMenuItem = null;
        this._orbTestingSensors = new Set();
        this._orbSpeedResults = {};

        const savedSt = this._getStr('speedtest-result', '');
        if (savedSt) {
            try {
                this._speedtestResult = JSON.parse(savedSt);
            } catch (e) {}
        }

        const savedOrb = this._getStr('orb-speedtest-results', '');
        if (savedOrb) {
            try {
                this._orbSpeedResults = JSON.parse(savedOrb);
            } catch (e) {}
        }

        this._speedtestHistory = {};
        const savedHist = this._getStr('speedtest-history', '{}');
        if (savedHist) {
            try {
                this._speedtestHistory = JSON.parse(savedHist);
            } catch (e) {}
        }
        // Initial-Seeding: Falls Historie für gespeicherte Ergebnisse noch leer ist, initial befüllen
        if (this._speedtestResult && this._speedtestResult.status === 'ok') {
            const defaultConnId = 'conn_1';
            if (!this._speedtestHistory[defaultConnId] || this._speedtestHistory[defaultConnId].length === 0) {
                this._speedtestHistory[defaultConnId] = [{
                    timestamp: this._speedtestResult.timestamp || Math.floor(Date.now() / 1000),
                    source: 'lokal',
                    download_mbps: this._speedtestResult.download_mbps,
                    upload_mbps: this._speedtestResult.upload_mbps,
                    ping_ms: this._speedtestResult.ping_ms,
                }];
                if (this._settings) {
                    try {
                        this._settings.set_string('speedtest-history', JSON.stringify(this._speedtestHistory));
                    } catch (e) {}
                }
            }
        }

        // Dark-Mode Erkennung über GNOME Interface Settings
        try {
            this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
            this._interfaceSettingsChangedId = this._interfaceSettings.connect('changed::color-scheme', () => {
                this._menuEpoch = (this._menuEpoch || 0) + 1;
                this._updateColors();
            });
        } catch (e) {
            this._interfaceSettings = null;
            this._interfaceSettingsChangedId = null;
        }

        this._buildIndicator();
        this._schedulePoll(1);

        this._settingsChangedId = this._settings.connect('changed', (s, key) => {
            if (key === 'secrets-revision') {
                this._refreshSecrets();
                return;
            }
            // Jede Einstellung kann den Aufbau des Menüs ändern
            this._menuEpoch = (this._menuEpoch || 0) + 1;
            if (key === 'panel-position') {
                this._repositionIndicator();
            } else if (key.includes('color')) {
                this._updateColors();
            } else if (key === 'unit-display' || key === 'bar-unit-format') {
                this._applyLayoutClasses();
            } else if (key === 'speedtest-history') {
                const updatedHist = this._getStr('speedtest-history', '{}');
                try {
                    this._speedtestHistory = JSON.parse(updatedHist);
                } catch (e) {
                    this._speedtestHistory = {};
                }
            }
            this._schedulePoll(1);
        });

        console.log(`[snmpbar] Extension ${this.uuid} aktiviert.`);
    }

    disable() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = null;
        }

        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }

        if (this._hoverSidecar) {
            if (this._hoverSidecar.get_parent()) {
                this._hoverSidecar.get_parent().remove_child(this._hoverSidecar);
            }
            this._hoverSidecar.destroy();
            this._hoverSidecar = null;
        }

        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = null;
        }

        if (this._interfaceSettings && this._interfaceSettingsChangedId) {
            this._interfaceSettings.disconnect(this._interfaceSettingsChangedId);
            this._interfaceSettingsChangedId = null;
        }
        this._interfaceSettings = null;

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        if (this._updateTimeoutId) {
            GLib.source_remove(this._updateTimeoutId);
            this._updateTimeoutId = null;
        }
        if (this._updateCancellable) {
            this._updateCancellable.cancel();
            this._updateCancellable = null;
        }
        if (this._updateChecker) {
            this._updateChecker.destroy();
            this._updateChecker = null;
        }
        this._updateStatus = null;

        this._secrets = null;
        this._secretsLoading = null;
        this._isSpeedtesting = false;
        this._speedtestResult = null;
        this._orbSpeedResults = null;
        this._speedtestHistory = null;
        this._speedtestMenuItem = null;
        this._menuSignature = null;
        this._liveUpdaters = null;
        this._cardsAdj = null;
        this._sidecarSource = null;
        this._menuDirty = false;
        this._orbTestingSensors = null;
        this._settings = null;
        console.log(`[snmpbar] Extension ${this.uuid} deaktiviert.`);
    }

    _formatHistoryDate(ts) {
        if (!ts) return '--';
        try {
            const date = new Date(ts * 1000);
            const now = new Date();
            const isToday = date.toDateString() === now.toDateString();
            const hours = String(date.getHours()).padStart(2, '0');
            const mins = String(date.getMinutes()).padStart(2, '0');
            if (isToday) {
                return `Heute ${hours}:${mins}`;
            }
            const day = String(date.getDate()).padStart(2, '0');
            const month = String(date.getMonth() + 1).padStart(2, '0');
            return `${day}.${month}. ${hours}:${mins}`;
        } catch (e) {
            return '--';
        }
    }

    _addSpeedtestRecord(connId, record) {
        if (!connId || !record) return;
        const maxLimit = Math.max(1, Math.min(10, this._getInt('speedtest-history-max', 10)));
        if (!this._speedtestHistory) {
            this._speedtestHistory = {};
        }
        if (!Array.isArray(this._speedtestHistory[connId])) {
            this._speedtestHistory[connId] = [];
        }
        this._speedtestHistory[connId].unshift(record);
        if (this._speedtestHistory[connId].length > maxLimit) {
            this._speedtestHistory[connId] = this._speedtestHistory[connId].slice(0, maxLimit);
        }
        if (this._settings) {
            try {
                this._settings.set_string('speedtest-history', JSON.stringify(this._speedtestHistory));
            } catch (e) {
                console.error(`[snmpbar] Fehler beim Speichern der Speedtest-Historie: ${e}`);
            }
        }
    }

    _formatTimeAgo(timestamp) {
        if (!timestamp) return '';
        const now = Date.now() / 1000;
        const diff = Math.max(0, Math.floor(now - timestamp));
        if (diff < 60) return 'gerade eben';
        const mins = Math.floor(diff / 60);
        if (mins < 60) return `vor ${mins} Min.`;
        const hours = Math.floor(mins / 60);
        if (hours < 24) return `vor ${hours} Std.`;
        const days = Math.floor(hours / 24);
        return `vor ${days} Tg.`;
    }

    _copyToClipboard(text, label = 'IP kopiert') {
        if (!text) return;
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
            try {
                showOsd('edit-copy-symbolic', `${label}: ${text}`);
            } catch (e) {
                Main.notify('snmpbar', `${label}: ${text}`);
            }
        } catch (err) {
            console.error(`[snmpbar] Fehler beim Kopieren in Zwischenablage: ${err}`);
        }
    }

    _runSpeedtest() {
        if (this._isSpeedtesting) return;
        this._isSpeedtesting = true;
        this._menuSignature = null;   // Menüeintrag wird gleich direkt geändert
        if (this._speedtestMenuItem) {
            this._speedtestMenuItem.label.set_text('Speedtest läuft... (~15-20s)');
            if (typeof this._speedtestMenuItem.setIcon === 'function') {
                this._speedtestMenuItem.setIcon('emblem-synchronizing-symbolic');
            }
            this._speedtestMenuItem.set_reactive(false);
        }

        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/python3', this._backendScript, '--speedtest'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );

            proc.communicate_utf8_async(null, null, (source, res) => {
                this._isSpeedtesting = false;
                try {
                    const [, stdout, stderr] = source.communicate_utf8_finish(res);
                    if (stdout) {
                        const result = JSON.parse(stdout);
                        if (result && result.status === 'ok') {
                            this._speedtestResult = result;
                            if (this._settings) {
                                this._settings.set_string('speedtest-result', JSON.stringify(result));
                            }
                            const homeConnId = (this._lastData && this._lastData.connections && this._lastData.connections[0])
                                ? (this._lastData.connections[0].id || 'conn_1')
                                : 'conn_1';
                            this._addSpeedtestRecord(homeConnId, {
                                timestamp: result.timestamp || Math.floor(Date.now() / 1000),
                                source: 'lokal',
                                download_mbps: result.download_mbps,
                                upload_mbps: result.upload_mbps,
                                ping_ms: result.ping_ms,
                            });
                        } else if (result && result.message) {
                            console.warn(`[snmpbar] Speedtest-Warnung: ${result.message}`);
                        }
                    }
                } catch (e) {
                    console.error(`[snmpbar] Fehler bei Speedtest-Verarbeitung: ${e}`);
                } finally {
                    if (this._lastData) {
                        this._buildMenu(this._lastData);
                    }
                }
            });
        } catch (err) {
            this._isSpeedtesting = false;
            console.error(`[snmpbar] Konnte Speedtest nicht starten: ${err}`);
            if (this._lastData) {
                this._buildMenu(this._lastData);
            }
        }
    }

    _getOrbSpeedResult(conn) {
        if (!conn || !this._orbSpeedResults) return null;
        const targetSensor = (conn.orb && (conn.orb.orb_id || conn.orb.name)) || conn.orb_name || '';
        const candidateKeys = [
            conn.id,
            targetSensor,
            conn.orb_name,
            (conn.orb && conn.orb.orb_id),
            (conn.orb && conn.orb.name),
        ].filter(Boolean);

        for (const k of candidateKeys) {
            const strK = String(k);
            if (this._orbSpeedResults[strK]) return this._orbSpeedResults[strK];
            if (this._orbSpeedResults[strK.toLowerCase()]) return this._orbSpeedResults[strK.toLowerCase()];
            const baseK = strK.split('(')[0].trim().toLowerCase();
            if (this._orbSpeedResults[baseK]) return this._orbSpeedResults[baseK];
        }
        return null;
    }

    _triggerOrbSpeedtest(conn) {
        if (!conn) return;
        const orbToken = this._getOrbToken();
        const targetSensor = (conn.orb && (conn.orb.orb_id || conn.orb.name)) || conn.orb_name;
        if (!orbToken || !targetSensor) {
            Main.notify(_('Orbspeed'), _('Kein ORB-Sensor oder Token für diesen Standort hinterlegt.'));
            return;
        }

        if (!this._orbTestingSensors) {
            this._orbTestingSensors = new Set();
        }

        const sensorKey = conn.id || targetSensor;
        if (this._orbTestingSensors.has(sensorKey)) {
            return;
        }

        this._orbTestingSensors.add(sensorKey);
        if (this._lastData) {
            this._buildMenu(this._lastData);
        }

        showOsd('speedometer-symbolic', `Orbspeed: Messung auf „${conn.name}“ gestartet...`);

        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/python3', this._backendScript, '--trigger-orb-speedtest', targetSensor],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );

            proc.communicate_utf8_async(JSON.stringify({orb_token: orbToken}), null, (source, res) => {
                if (this._orbTestingSensors) {
                    this._orbTestingSensors.delete(sensorKey);
                }
                try {
                    const [, stdout] = source.communicate_utf8_finish(res);
                    if (stdout) {
                        const parsed = JSON.parse(stdout);
                        if (parsed && parsed.status === 'ok') {
                            const resObj = {
                                download_mbps: parsed.download_mbps,
                                upload_mbps: parsed.upload_mbps,
                                ping_ms: parsed.ping_ms,
                                timestamp: parsed.timestamp || Math.floor(Date.now() / 1000),
                            };

                            if (!this._orbSpeedResults) {
                                this._orbSpeedResults = {};
                            }

                            const keysToStore = [
                                conn.id,
                                targetSensor,
                                parsed.orb_id,
                                parsed.name,
                                conn.orb_name,
                                (conn.orb && conn.orb.orb_id),
                                (conn.orb && conn.orb.name),
                            ].filter(Boolean);

                            for (const k of keysToStore) {
                                const strK = String(k);
                                this._orbSpeedResults[strK] = resObj;
                                this._orbSpeedResults[strK.toLowerCase()] = resObj;
                                const baseK = strK.split('(')[0].trim().toLowerCase();
                                this._orbSpeedResults[baseK] = resObj;
                            }

                            if (this._settings) {
                                this._settings.set_string('orb-speedtest-results', JSON.stringify(this._orbSpeedResults));
                            }

                            this._addSpeedtestRecord(conn.id || 'conn_1', {
                                timestamp: resObj.timestamp,
                                source: 'orb',
                                download_mbps: resObj.download_mbps,
                                upload_mbps: resObj.upload_mbps,
                                ping_ms: resObj.ping_ms,
                            });

                            showOsd('speedometer-symbolic', `Orbspeed ${conn.name}: ↓ ${parsed.download_mbps || '--'} Mbit · ↑ ${parsed.upload_mbps || '--'} Mbit`);
                        } else if (parsed && parsed.message) {
                            Main.notify(_('Orbspeed Fehler'), parsed.message);
                        }
                    }
                } catch (e) {
                    console.error(`[snmpbar] Fehler beim Orbspeed-Test: ${e}`);
                } finally {
                    if (this._lastData) {
                        this._buildMenu(this._lastData);
                    }
                }
            });
        } catch (err) {
            if (this._orbTestingSensors) {
                this._orbTestingSensors.delete(sensorKey);
            }
            console.error(`[snmpbar] Subprocess-Start für Orbspeed fehlgeschlagen: ${err}`);
            if (this._lastData) {
                this._buildMenu(this._lastData);
            }
        }
    }

    async _checkForUpdate() {
        if (!this._updateChecker || !this._getBool('update-check-enabled', true)) {
            this._updateStatus = null;
            return;
        }
        const status = await this._updateChecker.checkForUpdates(this._updateCancellable);
        if (!this._updateChecker) return;   // inzwischen deaktiviert
        const before = this._updateStatus?.updateAvailable;
        this._updateStatus = status;
        if (status.updateAvailable !== before && this._lastData)
            this._buildMenu(this._lastData);
    }

    // Lädt Zugangsdaten aus dem Schlüsselbund (ohne Dialog) und migriert ggf. alte Klartext-Werte aus dconf.
    _refreshSecrets() {
        if (this._secretsLoading) return this._secretsLoading;
        const settings = this._settings;
        this._secretsLoading = (async () => {
            try {
                await Secrets.migrateLegacy(settings, false);
                const res = await Secrets.loadSecrets();
                if (!this._secrets) return;   // Extension wurde inzwischen deaktiviert
                this._secrets = res.values;
                this._secretsLocked = res.locked;
                this._secretsLoaded = true;
                this._secretsCheckedAt = GLib.get_monotonic_time();
            } catch (e) {
                console.warn(`[snmpbar] Zugangsdaten konnten nicht geladen werden: ${e}`);
            } finally {
                this._secretsLoading = null;
            }
        })();
        return this._secretsLoading;
    }

    // Community/Token: Schlüsselbund hat Vorrang, dconf-Klartext nur als Fallback bis zur Migration
    _secretOrLegacy(key, legacy = '') {
        const v = this._secrets ? this._secrets[key] : undefined;
        return (v !== undefined && v !== '') ? v : legacy;
    }

    _getOrbToken() {
        return this._secretOrLegacy(Secrets.KEY_ORB, this._getStr('orb-api-token', ''));
    }

    _getStr(key, fallback = '') {
        try {
            if (this._settings && this._settings.settings_schema && this._settings.settings_schema.has_key(key)) {
                return this._settings.get_string(key);
            }
        } catch (e) {}
        return fallback;
    }

    _getBool(key, fallback = false) {
        try {
            if (this._settings && this._settings.settings_schema && this._settings.settings_schema.has_key(key)) {
                return this._settings.get_boolean(key);
            }
        } catch (e) {}
        return fallback;
    }

    _getInt(key, fallback = 3) {
        try {
            if (this._settings && this._settings.settings_schema && this._settings.settings_schema.has_key(key)) {
                return this._settings.get_int(key);
            }
        } catch (e) {}
        return fallback;
    }

    _buildIndicator() {
        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._indicator.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen) {
                this._cardsScrollValue = 0;   // frisch geöffnet: Karten von oben zeigen
                if (this._cardsAdj) this._cardsAdj.value = 0;
                if (this._menuDirty) this._refreshMenu(this._lastData);
            }
            if (!isOpen) {
                this._hideHoverSidecar(true);
            }
        });

        this._panelBox = new St.BoxLayout({
            style_class: 'snmpbar-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
            vertical: false,
        });

        this._mainIcon = new St.Icon({
            icon_name: 'network-transmit-receive-symbolic',
            style_class: 'system-status-icon',
        });
        this._panelBox.add_child(this._mainIcon);

        this._labelBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._downLabel = new St.Label({
            text: '↓ --.-',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._upLabel = new St.Label({
            text: '↑ --.-',
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (this._downLabel.clutter_text) {
            this._downLabel.clutter_text.set_line_wrap(false);
            this._downLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
        }
        if (this._upLabel.clutter_text) {
            this._upLabel.clutter_text.set_line_wrap(false);
            this._upLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
        }

        this._labelBox.add_child(this._downLabel);
        this._labelBox.add_child(this._upLabel);
        this._panelBox.add_child(this._labelBox);

        this._sparkline = new SparklineGraph(46, 20);
        this._panelBox.add_child(this._sparkline);

        this._indicator.add_child(this._panelBox);

        this._applyLayoutClasses();
        this._updateColors();
        this._addToPanel();
    }

    _addToPanel() {
        const pos = this._getStr('panel-position', 'right');
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, pos);
    }

    _repositionIndicator() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._buildIndicator();
    }

    _applyLayoutClasses() {
        const unitMode = this._getStr('unit-display', 'both');
        const unitFmt = this._getStr('bar-unit-format', 'compact');

        if (this._labelBox) {
            this._labelBox.set_style_class_name(
                `snmpbar-label-box snmpbar-box-${unitFmt} snmpbar-boxmode-${unitMode}`
            );
        }
        if (this._downLabel) {
            this._downLabel.set_style_class_name(
                `snmpbar-down-label snmpbar-fmt-${unitFmt} snmpbar-mode-${unitMode}`
            );
        }
        if (this._upLabel) {
            this._upLabel.set_style_class_name(
                `snmpbar-up-label snmpbar-fmt-${unitFmt} snmpbar-mode-${unitMode}`
            );
        }
    }

    _updateColors() {
        // Bar-Textfarben (Default: Weiß und extrem helles Grau)
        const barDownColor = this._getStr('bar-color-download', '#ffffff');
        const barUpColor = this._getStr('bar-color-upload', '#d0d0d0');

        this._downLabel.set_style(`color: ${barDownColor};`);
        this._upLabel.set_style(`color: ${barUpColor};`);

        // Top-Bar Graph-Farben (Default: Blau und Grün)
        const barGraphDownColor = this._getStr('bar-graph-color-download',
                                  this._getStr('graph-color-download', '#3584e4'));
        const barGraphUpColor = this._getStr('bar-graph-color-upload',
                                this._getStr('graph-color-upload', '#33d17a'));
        const barGraphBgColor = this._getStr('bar-graph-bg-color', '#00000040');
        this._sparkline.setColors(barGraphDownColor, barGraphUpColor, barGraphBgColor);

        // Auch Dropdown-Menü bei Farbänderung direkt neu rendern
        if (this._lastData) {
            this._buildMenu(this._lastData);
        }
    }

    _getOrCreateHistory(key) {
        if (!this._histories[key]) {
            this._histories[key] = { rx: [], tx: [] };
        }
        return this._histories[key];
    }

    _pushSample(key, rx, tx) {
        const h = this._getOrCreateHistory(key);
        h.rx.push(rx);
        if (h.rx.length > MAX_HISTORY) h.rx.shift();
        h.tx.push(tx);
        if (h.tx.length > MAX_HISTORY) h.tx.shift();
    }

    _formatText(metric, unitMode, unitFmt = 'compact') {
        if (!metric) {
            if (unitFmt === 'compact') {
                if (unitMode === 'bits') return { down: '↓   --.- b', up: '↑   --.- b', combined: '↓   --.- b    ↑   --.- b' };
                if (unitMode === 'bytes') return { down: '↓   --.- B', up: '↑   --.- B', combined: '↓   --.- B    ↑   --.- B' };
                return { down: '↓   --.- b (  --.- B)', up: '↑   --.- b (  --.- B)', combined: '↓   --.- b (  --.- B)    ↑   --.- b (  --.- B)' };
            } else if (unitFmt === 'short') {
                if (unitMode === 'bits') return { down: '↓   --.-  b', up: '↑   --.-  b', combined: '↓   --.-  b    ↑   --.-  b' };
                if (unitMode === 'bytes') return { down: '↓   --.-  B', up: '↑   --.-  B', combined: '↓   --.-  B    ↑   --.-  B' };
                return { down: '↓   --.-  b (  --.-  B)', up: '↑   --.-  b (  --.-  B)', combined: '↓   --.-  b (  --.-  B)    ↑   --.-  b (  --.-  B)' };
            } else {
                if (unitMode === 'bits') return { down: '↓   --.-  bit', up: '↑   --.-  bit', combined: '↓   --.-  bit    ↑   --.-  bit' };
                if (unitMode === 'bytes') return { down: '↓   --.-  B', up: '↑   --.-  B', combined: '↓   --.-  B    ↑   --.-  B' };
                return {
                    down: '↓   --.-  bit (  --.-  B)',
                    up: '↑   --.-  bit (  --.-  B)',
                    combined: '↓   --.-  bit (  --.-  B)    ↑   --.-  bit (  --.-  B)'
                };
            }
        }

        let rx = '';
        let tx = '';
        let rxB = '';
        let txB = '';

        if (unitFmt === 'compact') {
            rx = metric.rx_compact || metric.rx_formatted;
            tx = metric.tx_compact || metric.tx_formatted;
            rxB = metric.rx_bytes_compact || metric.rx_bytes_formatted;
            txB = metric.tx_bytes_compact || metric.tx_bytes_formatted;
        } else if (unitFmt === 'short') {
            rx = metric.rx_short || metric.rx_formatted;
            tx = metric.tx_short || metric.tx_formatted;
            rxB = metric.rx_bytes_short || metric.rx_bytes_formatted;
            txB = metric.tx_bytes_short || metric.tx_bytes_formatted;
        } else {
            rx = metric.rx_formatted;
            tx = metric.tx_formatted;
            rxB = metric.rx_bytes_formatted;
            txB = metric.tx_bytes_formatted;
        }

        let down = '';
        let up = '';

        if (unitMode === 'bits') {
            down = `↓ ${rx}`;
            up = `↑ ${tx}`;
        } else if (unitMode === 'bytes') {
            down = `↓ ${rxB}`;
            up = `↑ ${txB}`;
        } else {
            // 'both'
            down = `↓ ${rx} (${rxB})`;
            up = `↑ ${tx} (${txB})`;
        }

        return { down, up, combined: `${down}    ${up}` };
    }

    _formatSingleBps(bps, unitMode = 'both', unitFmt = 'compact') {
        const bytesSec = bps / 8.0;
        let bitStr = '';
        let byteStr = '';

        if (unitFmt === 'compact') {
            if (bps >= 1e9) bitStr = `${(bps / 1e9).toFixed(1)} G`;
            else if (bps >= 1e6) bitStr = `${(bps / 1e6).toFixed(1)} M`;
            else if (bps >= 1e3) bitStr = `${(bps / 1e3).toFixed(1)} k`;
            else bitStr = `${Math.round(bps)} b`;

            if (bytesSec >= 1e9) byteStr = `${(bytesSec / 1e9).toFixed(1)} GB`;
            else if (bytesSec >= 1e6) byteStr = `${(bytesSec / 1e6).toFixed(1)} MB`;
            else if (bytesSec >= 1e3) byteStr = `${(bytesSec / 1e3).toFixed(1)} KB`;
            else byteStr = `${Math.round(bytesSec)} B`;
        } else if (unitFmt === 'short') {
            if (bps >= 1e9) bitStr = `${(bps / 1e9).toFixed(1)} Gb`;
            else if (bps >= 1e6) bitStr = `${(bps / 1e6).toFixed(1)} Mb`;
            else if (bps >= 1e3) bitStr = `${(bps / 1e3).toFixed(1)} kb`;
            else bitStr = `${Math.round(bps)} b`;

            if (bytesSec >= 1e9) byteStr = `${(bytesSec / 1e9).toFixed(1)} GB`;
            else if (bytesSec >= 1e6) byteStr = `${(bytesSec / 1e6).toFixed(1)} MB`;
            else if (bytesSec >= 1e3) byteStr = `${(bytesSec / 1e3).toFixed(1)} KB`;
            else byteStr = `${Math.round(bytesSec)} B`;
        } else {
            // full
            if (bps >= 1e9) bitStr = `${(bps / 1e9).toFixed(1)} Gbit/s`;
            else if (bps >= 1e6) bitStr = `${(bps / 1e6).toFixed(1)} Mbit/s`;
            else if (bps >= 1e3) bitStr = `${(bps / 1e3).toFixed(1)} kbit/s`;
            else bitStr = `${Math.round(bps)} bit/s`;

            if (bytesSec >= 1e9) byteStr = `${(bytesSec / 1e9).toFixed(1)} GB/s`;
            else if (bytesSec >= 1e6) byteStr = `${(bytesSec / 1e6).toFixed(1)} MB/s`;
            else if (bytesSec >= 1e3) byteStr = `${(bytesSec / 1e3).toFixed(1)} KB/s`;
            else byteStr = `${Math.round(bytesSec)} B/s`;
        }

        if (unitMode === 'bits') return bitStr;
        if (unitMode === 'bytes') return byteStr;
        return `${bitStr} (${byteStr})`;
    }

    _getHoverSidecar() {
        if (!this._hoverSidecar) {
            this._hoverSidecar = new St.BoxLayout({
                vertical: true,
                style_class: 'snmpbar-sidecar',
                reactive: false,
                can_focus: false,
            });
            Main.uiGroup.add_child(this._hoverSidecar);
            this._hoverSidecar.hide();
        }
        return this._hoverSidecar;
    }

    _refreshHoverSidecar() {
        const src = this._sidecarSource;
        if (!src || !this._hoverSidecar?.visible) return;
        const conn = this._lastData?.connections?.find(c => c.id === src.connId);
        if (!conn) return;
        const iface = src.ifaceIndex === undefined
            ? null
            : conn.interfaces?.find(i => i.index === src.ifaceIndex);
        const dark = src.isDarkMode;
        const color = (dir, fallback) => {
            const light = this._getStr(`dropdown-graph-color-${dir}`, fallback);
            return dark ? this._getStr(`dropdown-dark-graph-color-${dir}`, light) : light;
        };
        const fill = box => this._populateSidecar(box, conn, iface, src.hist, dark,
            this._getStr('unit-display', 'both'), this._getStr('bar-unit-format', 'compact'),
            color('download', '#3584e4'), color('upload', '#33d17a'));
        const fresh = new St.BoxLayout({ vertical: true });
        fill(fresh);
        if (!this._syncActor(this._hoverSidecar, fresh)) {
            // Aufbau des Flyovers hat sich geändert: neu füllen
            this._hoverSidecar.destroy_all_children();
            fill(this._hoverSidecar);
        }
        fresh.destroy();
    }

    // Überträgt Texte, Stile, Symbole und Graphdaten; false, wenn der Aufbau abweicht
    _syncActor(shown, fresh) {
        const a = shown.get_children(), b = fresh.get_children();
        if (shown.constructor !== fresh.constructor || a.length !== b.length) return false;
        for (const key of ['text', 'icon_name', 'style']) {
            if (key in fresh && shown[key] !== fresh[key]) shown[key] = fresh[key];
        }
        if (fresh._history && JSON.stringify([shown._history, shown._color]) !== JSON.stringify([fresh._history, fresh._color])) {
            shown._history = fresh._history;
            shown._color = fresh._color;
            shown.queue_repaint();
        }
        return a.every((child, i) => this._syncActor(child, b[i]));
    }

    _hideHoverSidecar(immediate = false) {
        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }

        if (immediate) {
            if (this._hoverSidecar) {
                this._hoverSidecar.hide();
            }
            return;
        }

        this._sidecarHideTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
            if (this._hoverSidecar) {
                this._hoverSidecar.hide();
            }
            this._sidecarHideTimeout = null;
            return GLib.SOURCE_REMOVE;
        });
    }

    _showHoverSidecar(conn, iface, targetActor, hist, isDarkMode) {
        if (!this._getBool('show-hover-popout', true)) return;
        if (!this._indicator || !this._indicator.menu || !this._indicator.menu.isOpen) return;

        if (this._sidecarHideTimeout) {
            GLib.source_remove(this._sidecarHideTimeout);
            this._sidecarHideTimeout = null;
        }

        const sidecar = this._getHoverSidecar();
        sidecar.destroy_all_children();
        // Merken, womit es gefüllt wurde, damit es bei neuen Messwerten mitläuft
        this._sidecarSource = {connId: conn.id, ifaceIndex: iface?.index, hist, isDarkMode};

        const unitMode = this._getStr('unit-display', 'both');
        const unitFmt = this._getStr('bar-unit-format', 'compact');
        const graphDownColor = isDarkMode
            ? this._getStr('dropdown-dark-graph-color-download', this._getStr('dropdown-graph-color-download', '#3584e4'))
            : this._getStr('dropdown-graph-color-download', '#3584e4');
        const graphUpColor = isDarkMode
            ? this._getStr('dropdown-dark-graph-color-upload', this._getStr('dropdown-graph-color-upload', '#33d17a'))
            : this._getStr('dropdown-graph-color-upload', '#33d17a');

        this._populateSidecar(sidecar, conn, iface, hist, isDarkMode, unitMode, unitFmt, graphDownColor, graphUpColor);

        sidecar.show();

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._hoverSidecar || !this._indicator || !this._indicator.menu || !this._indicator.menu.isOpen) {
                return GLib.SOURCE_REMOVE;
            }

            try {
                if (!targetActor || !targetActor.get_stage || !targetActor.get_stage()) {
                    return GLib.SOURCE_REMOVE;
                }
                const [menuX, menuY] = this._indicator.menu.actor.get_transformed_position();
                const [menuW, menuH] = this._indicator.menu.actor.get_transformed_size();
                const [targetX, targetY] = targetActor.get_transformed_position();

                const monitor = Main.layoutManager.findMonitorForActor(this._indicator.menu.actor) || Main.layoutManager.primaryMonitor;
                const monitorRight = monitor.x + monitor.width;
                const monitorBottom = monitor.y + monitor.height;

                const sidecarW = sidecar.width > 0 ? sidecar.width : 460;
                const sidecarH = sidecar.height > 0 ? sidecar.height : 360;

                let posX = menuX + menuW + 8;
                if (posX + sidecarW > monitorRight - 10) {
                    posX = menuX - sidecarW - 8;
                }
                if (posX < monitor.x + 8) {
                    posX = monitor.x + 8;
                }

                const panelH = Main.panel ? Main.panel.height : 32;
                const minY = monitor.y + panelH + 8;
                const maxY = monitorBottom - sidecarH - 12;

                let posY = targetY - 20;
                if (posY < minY) posY = minY;
                if (posY > maxY) posY = Math.max(minY, maxY);

                sidecar.set_position(Math.round(posX), Math.round(posY));
                Main.uiGroup.set_child_above_sibling(sidecar, null);
            } catch (e) {
                console.error(`[snmpbar] Fehler bei Sidecar-Positionierung: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _populateSidecar(sidecar, conn, iface, hist, isDarkMode, unitMode, unitFmt, graphDownColor, graphUpColor) {
        const sidecarBg = isDarkMode ? '#242424' : '#ffffff';
        const sidecarBorder = isDarkMode ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.14)';
        const cardTextColor = isDarkMode ? '#f6f6f6' : '#1a1a1a';
        const sectionColor = isDarkMode ? '#ffffff' : '#111111';
        const mutedColor = isDarkMode ? '#9a9a9a' : '#555555';
        const badgeBg = isDarkMode ? '#1c1c1f' : '#f4f4f6';
        const detailBorder = isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';

        sidecar.style = `background-color: ${sidecarBg}; border: 1px solid ${sidecarBorder}; border-radius: 12px; padding: 14px 16px; min-width: 460px; max-width: 500px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);`;

        // 1. Header
        const headerRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const isLocalConn = conn.is_local || ['localhost', 'local', '127.0.0.1'].includes(String(conn.host).toLowerCase());
        const headerIconName = iface ? (iface.icon || 'network-wired-symbolic') : (isLocalConn ? 'computer-symbolic' : 'network-server-symbolic');
        const headerIcon = new St.Icon({
            icon_name: headerIconName,
            icon_size: 18,
            style: `margin-right: 8px; color: ${cardTextColor};`,
        });
        headerRow.add_child(headerIcon);

        const titleText = iface
            ? `${conn.name} · ${iface.name}`
            : `${conn.name} · ${conn.aggregated_name || 'Load-Balancer Gesamt'}`;
        const titleLabel = new St.Label({
            text: titleText,
            style: `color: ${sectionColor}; font-weight: 800; font-size: 13px;`,
        });
        headerRow.add_child(titleLabel);

        const isUp = iface ? iface.is_up : conn.is_online;
        const statusColor = isUp ? (isDarkMode ? '#33d17a' : '#26a269') : (isDarkMode ? '#f66151' : '#c01c28');
        const statusBadge = new St.Label({
            text: isUp ? '  {Online}' : '  {Offline}',
            style: `color: ${statusColor}; font-weight: bold; font-size: 11px; margin-left: 6px;`,
        });
        headerRow.add_child(statusBadge);

        const uptimeStr = iface ? iface.uptime_str : conn.uptime_formatted;
        if (isUp && uptimeStr) {
            const cleanUptime = uptimeStr.startsWith('Online ') ? uptimeStr : `(${uptimeStr})`;
            const uptimeLabel = new St.Label({
                text: ` ${cleanUptime}`,
                style: `color: ${mutedColor}; font-size: 11px; margin-left: 4px;`,
            });
            headerRow.add_child(uptimeLabel);
        }
        sidecar.add_child(headerRow);

        // 2. Leitungs- & Netzwerk-Details (Telemetry Box)
        const hasDetails = iface && (
            (iface.is_up && iface.external_ip) ||
            !iface.is_up ||
            (iface.is_up && iface.dns_servers && iface.dns_servers.length > 0) ||
            (iface.is_up && iface.sync_formatted) ||
            (iface.is_up && iface.qos_formatted) ||
            iface.ip_type === 'Lokal'
        );

        if (hasDetails) {
            const detailBox = new St.BoxLayout({
                vertical: true,
                style: `background-color: ${badgeBg}; border: 1px solid ${detailBorder}; border-radius: 8px; padding: 8px 12px; margin-top: 8px; margin-bottom: 8px;`,
            });

            // Externe WAN-IP & CGNAT / Public Badge oder Offline-Hinweis
            if (iface.is_up && iface.external_ip) {
                const ipRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 3px;' });
                const ipLbl = new St.Label({
                    text: 'Externe IP:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const ipVal = new St.Label({
                    text: iface.external_ip,
                    style: `color: ${sectionColor}; font-weight: bold; font-size: 11px;`,
                });
                ipRow.add_child(ipLbl);
                ipRow.add_child(ipVal);

                const cgnatText = iface.is_cgnat ? '[CGNAT]' : '[Public IPv4]';
                const cgnatColor = iface.is_cgnat ? (isDarkMode ? '#f8e45c' : '#b36b00') : (isDarkMode ? '#62a0ea' : '#1c71d8');
                const cgnatBg = iface.is_cgnat ? (isDarkMode ? 'rgba(248, 228, 92, 0.15)' : 'rgba(198, 120, 0, 0.10)') : (isDarkMode ? 'rgba(98, 160, 234, 0.15)' : 'rgba(28, 113, 216, 0.10)');
                const cgnatBadge = new St.Label({
                    text: ` ${cgnatText} `,
                    style: `color: ${cgnatColor}; background-color: ${cgnatBg}; border-radius: 4px; font-weight: bold; font-size: 10px; margin-left: 6px; padding: 1px 4px;`,
                });
                ipRow.add_child(cgnatBadge);
                detailBox.add_child(ipRow);

                // IP-Reputation (nur für Public IPv4 bzw. wenn Reputationsdaten vorliegen)
                if (iface.reputation) {
                    const repRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 3px;' });
                    const repLbl = new St.Label({
                        text: 'Reputation:  ',
                        style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                    });
                    repRow.add_child(repLbl);

                    if (iface.reputation.is_clean) {
                        const okIcon = new St.Icon({
                            icon_name: 'emblem-ok-symbolic',
                            icon_size: 13,
                            style: `color: ${isDarkMode ? '#33d17a' : '#26a269'}; margin-right: 5px;`,
                        });
                        repRow.add_child(okIcon);

                        const engineCount = (iface.reputation.engines_checked && iface.reputation.engines_checked.length > 0)
                            ? iface.reputation.engines_checked.length
                            : 5;
                        const repVal = new St.Label({
                            text: `Sauber (${engineCount} Bot-/Abuse-Filter)`,
                            style: `color: ${isDarkMode ? '#33d17a' : '#26a269'}; font-weight: bold; font-size: 11px;`,
                        });
                        repRow.add_child(repVal);
                    } else {
                        const warnIcon = new St.Icon({
                            icon_name: 'dialog-warning-symbolic',
                            icon_size: 13,
                            style: `color: ${isDarkMode ? '#f66151' : '#c01c28'}; margin-right: 5px;`,
                        });
                        repRow.add_child(warnIcon);

                        const threatText = (iface.reputation.threats && iface.reputation.threats.length > 0)
                            ? iface.reputation.threats.join(', ')
                            : 'Gelistet';
                        const repVal = new St.Label({
                            text: `Gelistet: ${threatText}`,
                            style: `color: ${isDarkMode ? '#f66151' : '#c01c28'}; font-weight: bold; font-size: 11px;`,
                        });
                        repRow.add_child(repVal);
                    }
                    detailBox.add_child(repRow);
                }
            } else if (!iface.is_up && iface.ip_type !== 'Lokal') {
                const ipRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 3px;' });
                const ipLbl = new St.Label({
                    text: 'Externe IP:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const ipVal = new St.Label({
                    text: 'Offline (keine Verbindung)',
                    style: `color: ${isDarkMode ? '#f66151' : '#c01c28'}; font-weight: 600; font-size: 11px;`,
                });
                ipRow.add_child(ipLbl);
                ipRow.add_child(ipVal);
                detailBox.add_child(ipRow);
            }

            // DNS-Server (nur anzeigen wenn Interface Online ist)
            if (iface.is_up && iface.dns_servers && iface.dns_servers.length > 0) {
                const dnsRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 3px;' });
                const dnsLbl = new St.Label({
                    text: 'DNS:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const dnsVal = new St.Label({
                    text: iface.dns_servers.join(', '),
                    style: `color: ${sectionColor}; font-size: 11px;`,
                });
                dnsRow.add_child(dnsLbl);
                dnsRow.add_child(dnsVal);
                detailBox.add_child(dnsRow);
            }

            // Sync-Aushandlung (nur wenn Online)
            if (iface.is_up && iface.sync_formatted) {
                const syncRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 3px;' });
                const syncLbl = new St.Label({
                    text: 'Sync-Leitung:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const syncVal = new St.Label({
                    text: iface.sync_formatted,
                    style: `color: ${sectionColor}; font-weight: 500; font-size: 11px;`,
                });
                syncRow.add_child(syncLbl);
                syncRow.add_child(syncVal);
                detailBox.add_child(syncRow);
            }

            // QoS-Aushandlung (BNG/BRAS Shaper) (nur wenn Online)
            if (iface.is_up && iface.qos_formatted) {
                const qosRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 2px;' });
                const qosLbl = new St.Label({
                    text: 'QoS-Aushandlung:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const qosVal = new St.Label({
                    text: iface.qos_formatted,
                    style: `color: ${sectionColor}; font-weight: 500; font-size: 11px;`,
                });
                qosRow.add_child(qosLbl);
                qosRow.add_child(qosVal);
                detailBox.add_child(qosRow);
            }

            // Lokale Schnittstelle Details
            if (iface.ip_type === 'Lokal') {
                const locRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 2px;' });
                const locLbl = new St.Label({
                    text: 'Schnittstelle:  ',
                    style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
                });
                const locVal = new St.Label({
                    text: `${iface.index} (Lokales Linux-System /proc/net/dev)`,
                    style: `color: ${sectionColor}; font-size: 11px;`,
                });
                locRow.add_child(locLbl);
                locRow.add_child(locVal);
                detailBox.add_child(locRow);
            }

            sidecar.add_child(detailBox);
        } else if (!iface) {
            // Aggregated Gateway Summary
            const detailBox = new St.BoxLayout({
                vertical: true,
                style: `background-color: ${badgeBg}; border: 1px solid ${sidecarBorder}; border-radius: 6px; padding: 6px 10px; margin-top: 8px; margin-bottom: 8px;`,
            });
            const aggRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
            const aggLbl = new St.Label({
                text: 'Aggregierter Durchsatz:  ',
                style: `color: ${mutedColor}; font-weight: 600; font-size: 11px;`,
            });
            const aggVal = new St.Label({
                text: `${(conn.interfaces || []).length} Schnittstellen gesamt`,
                style: `color: ${sectionColor}; font-size: 11px;`,
            });
            aggRow.add_child(aggLbl);
            aggRow.add_child(aggVal);
            detailBox.add_child(aggRow);
            sidecar.add_child(detailBox);
        }

        // 2b. ORB Experience Card (falls ORB-Telemetrie für die Verbindung vorhanden ist)
        // Regel: Wenn Verbindung aggregiert ist, nur in der aggregierten Gesamtverbindung (iface === null) anzeigen, nicht in Unterverbindungen
        const ifaces = conn ? (conn.interfaces || []) : [];
        const isAggregated = typeof conn.show_aggregated === 'boolean'
            ? conn.show_aggregated
            : (ifaces.length > 1);
        const shouldShowOrb = conn && conn.orb && (!isAggregated || iface === null);

        if (shouldShowOrb) {
            const orb = conn.orb;
            const orbBox = new St.BoxLayout({
                vertical: true,
                style: `background-color: ${badgeBg}; border: 1px solid ${detailBorder}; border-radius: 8px; padding: 8px 12px; margin-top: 6px; margin-bottom: 8px;`,
            });

            // Header-Zeile: Titel, Status & ISP
            const orbHeadRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 6px;' });
            const orbSensorName = orb.name || conn.orb_name || 'Sensor';
            const orbTitle = new St.Label({
                text: `ORB Experience (${orbSensorName})`,
                style: `color: ${mutedColor}; font-weight: 700; font-size: 11px;`,
            });
            orbHeadRow.add_child(orbTitle);

            const isConn = orb.is_connected !== false;
            const orbStatusDot = new St.Label({
                text: isConn ? '  ● Connected' : '  ● Offline',
                style: `color: ${isConn ? (isDarkMode ? '#33d17a' : '#26a269') : (isDarkMode ? '#f66151' : '#c01c28')}; font-weight: 600; font-size: 11px; margin-left: 6px;`,
            });
            orbHeadRow.add_child(orbStatusDot);

            if (orb.isp) {
                const ispLbl = new St.Label({
                    text: ` · ${orb.isp}`,
                    style: `color: ${mutedColor}; font-size: 11px; margin-left: 4px;`,
                });
                orbHeadRow.add_child(ispLbl);
            }
            orbBox.add_child(orbHeadRow);

            // Metriken-Zeile: Gesamt-Score Badge + 3 Adwaita Symbolic Sub-Metriken
            const metricsRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });

            // Gesamt-Score Pill
            const scoreVal = typeof orb.score === 'number' ? orb.score : (orb.score != null ? parseInt(orb.score, 10) : null);
            const scoreText = scoreVal != null ? String(scoreVal) : '--';
            let scoreBg = isDarkMode ? 'rgba(51, 209, 122, 0.2)' : 'rgba(38, 162, 105, 0.15)';
            let scoreColor = isDarkMode ? '#33d17a' : '#26a269';
            if (typeof scoreVal === 'number') {
                if (scoreVal < 70) {
                    scoreBg = isDarkMode ? 'rgba(246, 97, 81, 0.2)' : 'rgba(192, 28, 40, 0.15)';
                    scoreColor = isDarkMode ? '#f66151' : '#c01c28';
                } else if (scoreVal < 85) {
                    scoreBg = isDarkMode ? 'rgba(248, 228, 92, 0.2)' : 'rgba(198, 120, 0, 0.15)';
                    scoreColor = isDarkMode ? '#f8e45c' : '#b36b00';
                }
            }

            const scoreBadge = new St.Label({
                text: ` ${scoreText} `,
                style: `background-color: ${scoreBg}; color: ${scoreColor}; font-weight: 800; font-size: 13px; border-radius: 6px; padding: 2px 7px; margin-right: 12px;`,
            });
            metricsRow.add_child(scoreBadge);

            // 1. Responsiveness (thunderbolt-symbolic)
            const respIcon = new St.Icon({
                icon_name: 'thunderbolt-symbolic',
                icon_size: 13,
                style: `color: ${sectionColor}; margin-right: 4px;`,
            });
            const respVal = new St.Label({
                text: `${orb.responsiveness != null ? orb.responsiveness : '--'} `,
                style: `color: ${sectionColor}; font-weight: bold; font-size: 11px;`,
            });
            const respLbl = new St.Label({
                text: 'Responsiveness  ',
                style: `color: ${mutedColor}; font-size: 11px; margin-right: 8px;`,
            });
            metricsRow.add_child(respIcon);
            metricsRow.add_child(respVal);
            metricsRow.add_child(respLbl);

            // 2. Zuverlässigkeit (security-high-symbolic)
            const relIcon = new St.Icon({
                icon_name: 'security-high-symbolic',
                icon_size: 13,
                style: `color: ${sectionColor}; margin-right: 4px;`,
            });
            const relVal = new St.Label({
                text: `${orb.reliability != null ? orb.reliability : '--'} `,
                style: `color: ${sectionColor}; font-weight: bold; font-size: 11px;`,
            });
            const relLbl = new St.Label({
                text: 'Zuverlässigkeit  ',
                style: `color: ${mutedColor}; font-size: 11px; margin-right: 8px;`,
            });
            metricsRow.add_child(relIcon);
            metricsRow.add_child(relVal);
            metricsRow.add_child(relLbl);

            // 3. Geschwindigkeit (speedometer-symbolic)
            const spdIcon = new St.Icon({
                icon_name: 'speedometer-symbolic',
                icon_size: 13,
                style: `color: ${sectionColor}; margin-right: 4px;`,
            });
            const spdVal = new St.Label({
                text: `${orb.speed != null ? orb.speed : '--'} `,
                style: `color: ${sectionColor}; font-weight: bold; font-size: 11px;`,
            });
            const spdLbl = new St.Label({
                text: 'Speed',
                style: `color: ${mutedColor}; font-size: 11px;`,
            });
            metricsRow.add_child(spdIcon);
            metricsRow.add_child(spdVal);
            metricsRow.add_child(spdLbl);

            orbBox.add_child(metricsRow);
            sidecar.add_child(orbBox);
        }

        // 2c. Speedtest-Historie (nur für aggregierte Verbindung oder nicht-aggregierte Standorte)
        const shouldShowHistory = (!isAggregated || iface === null);
        const connKey = (conn && conn.id) || 'conn_1';
        const historyRecords = (shouldShowHistory && this._speedtestHistory)
            ? (this._speedtestHistory[connKey] || [])
            : [];

        if (shouldShowHistory && historyRecords.length > 0) {
            const histBox = new St.BoxLayout({
                vertical: true,
                style: `background-color: ${badgeBg}; border: 1px solid ${detailBorder}; border-radius: 8px; padding: 8px 12px; margin-top: 6px; margin-bottom: 8px;`,
            });

            // Header-Zeile: Speedometer Icon + Titel
            const histHeadRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'margin-bottom: 6px;' });
            const histIcon = new St.Icon({
                icon_name: 'speedometer-symbolic',
                icon_size: 13,
                style: `color: ${sectionColor}; margin-right: 5px;`,
            });
            const histTitle = new St.Label({
                text: `Letzte Geschwindigkeitstests (${historyRecords.length})`,
                style: `color: ${sectionColor}; font-weight: 700; font-size: 11px;`,
            });
            histHeadRow.add_child(histIcon);
            histHeadRow.add_child(histTitle);
            histBox.add_child(histHeadRow);

            // Einträge
            historyRecords.forEach((rec, idx) => {
                const recRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: idx < historyRecords.length - 1 ? 'margin-bottom: 4px;' : '',
                });

                // 1. Datum / Zeit
                const dateStr = this._formatHistoryDate(rec.timestamp);
                const dateLbl = new St.Label({
                    text: `${dateStr}  `,
                    style: `color: ${mutedColor}; font-size: 11px; margin-right: 6px;`,
                });
                recRow.add_child(dateLbl);

                // 2. Quelle Badge [Lokal] oder [ORB]
                const isOrb = rec.source === 'orb';
                const badgeText = isOrb ? 'ORB' : 'Lokal';
                const badgeColor = isOrb
                    ? (isDarkMode ? '#c061cb' : '#9141ac')
                    : (isDarkMode ? '#62a0ea' : '#1c71d8');
                const badgeBgColor = isOrb
                    ? (isDarkMode ? 'rgba(192, 97, 203, 0.18)' : 'rgba(145, 65, 172, 0.12)')
                    : (isDarkMode ? 'rgba(98, 160, 234, 0.18)' : 'rgba(28, 113, 216, 0.12)');

                const srcBadge = new St.Label({
                    text: ` ${badgeText} `,
                    style: `color: ${badgeColor}; background-color: ${badgeBgColor}; border-radius: 4px; font-weight: bold; font-size: 10px; margin-right: 8px; padding: 1px 4px;`,
                });
                recRow.add_child(srcBadge);

                // 3. Ergebnis
                const dlFmt = rec.download_mbps != null ? `${rec.download_mbps} Mbit` : '--';
                const ulFmt = rec.upload_mbps != null ? `${rec.upload_mbps} Mbit` : '--';
                const pingFmt = rec.ping_ms ? ` (${rec.ping_ms} ms)` : '';
                const resLbl = new St.Label({
                    text: `↓ ${dlFmt} · ↑ ${ulFmt}${pingFmt}`,
                    style: `color: ${sectionColor}; font-weight: 500; font-size: 11px;`,
                });
                recRow.add_child(resLbl);

                histBox.add_child(recRow);
            });

            sidecar.add_child(histBox);
        }

        // 3. Download Graph
        const dlBox = new St.BoxLayout({ vertical: true, style: 'margin-top: 4px; margin-bottom: 8px;' });
        const dlHead = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const dlIcon = new St.Icon({
            icon_name: 'go-down-symbolic',
            icon_size: 13,
            style: `color: ${graphDownColor}; margin-right: 5px;`,
        });
        const dlTitle = new St.Label({
            text: 'Download',
            style: `color: ${sectionColor}; font-weight: bold; font-size: 12px;`,
        });
        dlHead.add_child(dlIcon);
        dlHead.add_child(dlTitle);

        const rxCurrent = (hist && hist.rx && hist.rx.length > 0) ? hist.rx[hist.rx.length - 1] : 0;
        const rxPeak = (hist && hist.rx && hist.rx.length > 0) ? Math.max(...hist.rx) : 0;
        const rxFmt = this._formatSingleBps(rxCurrent, unitMode, unitFmt);
        const rxPeakFmt = this._formatSingleBps(rxPeak, unitMode, unitFmt);

        const dlStatsLabel = new St.Label({
            text: `  Aktuell: ${rxFmt}  ·  Peak: ${rxPeakFmt}`,
            style: `color: ${mutedColor}; font-size: 11px; margin-left: 8px;`,
        });
        dlHead.add_child(dlStatsLabel);
        dlBox.add_child(dlHead);

        const dlGraph = new ScaledDetailGraph(440, 95);
        dlGraph.setData((hist && hist.rx) ? hist.rx : [], graphDownColor, isDarkMode);
        dlBox.add_child(dlGraph);
        sidecar.add_child(dlBox);

        // 4. Upload Graph
        const ulBox = new St.BoxLayout({ vertical: true, style: 'margin-top: 4px; margin-bottom: 4px;' });
        const ulHead = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const ulIcon = new St.Icon({
            icon_name: 'go-up-symbolic',
            icon_size: 13,
            style: `color: ${graphUpColor}; margin-right: 5px;`,
        });
        const ulTitle = new St.Label({
            text: 'Upload',
            style: `color: ${sectionColor}; font-weight: bold; font-size: 12px;`,
        });
        ulHead.add_child(ulIcon);
        ulHead.add_child(ulTitle);

        const txCurrent = (hist && hist.tx && hist.tx.length > 0) ? hist.tx[hist.tx.length - 1] : 0;
        const txPeak = (hist && hist.tx && hist.tx.length > 0) ? Math.max(...hist.tx) : 0;
        const txFmt = this._formatSingleBps(txCurrent, unitMode, unitFmt);
        const txPeakFmt = this._formatSingleBps(txPeak, unitMode, unitFmt);

        const ulStatsLabel = new St.Label({
            text: `  Aktuell: ${txFmt}  ·  Peak: ${txPeakFmt}`,
            style: `color: ${mutedColor}; font-size: 11px; margin-left: 8px;`,
        });
        ulHead.add_child(ulStatsLabel);
        ulBox.add_child(ulHead);

        const ulGraph = new ScaledDetailGraph(440, 95);
        ulGraph.setData((hist && hist.tx) ? hist.tx : [], graphUpColor, isDarkMode);
        ulBox.add_child(ulGraph);
        sidecar.add_child(ulBox);
    }

    // Das Menü wird nur gebaut, wenn es offen (oder noch leer) ist. Ein Neuaufbau bei jeder Abfrage
    // lässt den Speicher der Shell wachsen. Ein leeres Menü darf nicht bleiben: GNOME öffnet es nicht.
    _buildMenu(data) {
        this._lastData = data;
        const menu = this._indicator.menu;
        if (!menu.isOpen && !menu.isEmpty()) {
            this._menuDirty = true;
            return;
        }
        this._refreshMenu(data);
    }

    // Gleicher Aufbau: nur Werte an Ort und Stelle ändern (kein Flackern, keine neuen Objekte).
    // Neu gebaut wird nur, wenn sich Aufbau oder Einstellungen ändern.
    _refreshMenu(data) {
        this._menuDirty = false;
        if (this._menuSignature && this._menuSignature === this._menuStructure(data)) {
            try {
                this._liveUpdaters.forEach(update => update(data));
                this._refreshHoverSidecar();
                return;
            } catch (e) {
                console.warn(`[snmpbar] Menü wird neu gebaut: ${e}`);
            }
        }
        this._renderMenu(data);
    }

    // Alles, was den Aufbau des Menüs bestimmt – nicht die laufenden Messwerte
    _menuStructure(data) {
        const connections = data?.connections ?? [];
        return JSON.stringify([
            this._menuEpoch || 0,
            !!this._isSpeedtesting,
            this._speedtestResult?.status === 'ok',
            this._updateStatus?.updateAvailable ? this._updateStatus.remoteVersionName : '',
            !!(this._secretsLocked && this._secretsMissing),
            connections.map(c => {
                const sensorKey = c.id || (c.orb && (c.orb.orb_id || c.orb.name)) || c.orb_name;
                return [
                    c.id, c.name, c.host, !!c.is_local,
                    c.aggregated_name, c.show_aggregated, c.orb_name, !!c.orb, c.orb?.score != null,
                    !!this._orbTestingSensors?.has(sensorKey),
                    this._getOrbSpeedResult(c)?.download_mbps != null,
                    (c.interfaces || []).map(i => [
                        i.index, i.name, i.icon, i.show_graph,
                    ]),
                ];
            }),
        ]);
    }

    _speedtestText(st) {
        const meta = [st.ping_ms ? `${st.ping_ms} ms` : '', this._formatTimeAgo(st.timestamp)].filter(Boolean);
        const suffix = meta.length > 0 ? ` (${meta.join(' · ')})` : '';
        return `↓ ${st.download_mbps} Mbit · ↑ ${st.upload_mbps} Mbit${suffix}`;
    }

    _renderMenu(data) {
        this._menuDirty = false;
        this._menuSignature = null;
        this._liveUpdaters = [];
        const live = update => this._liveUpdaters.push(update);
        this._hideHoverSidecar(true);
        const menu = this._indicator.menu;
        menu.removeAll();

        // Gerätekarten in einem Scrollbereich, die Aktionen darunter bleiben fest stehen und damit erreichbar,
        // auch wenn die Karten höher sind als der Bildschirm.
        const cardsSection = new PopupMenu.PopupMenuSection();
        const cardsScroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        let cardsMaxHeight = 600;
        try {
            const workArea = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            // Platz für Trenner, Aktionszeilen und Menürand freihalten
            cardsMaxHeight = Math.max(240, Math.floor(workArea.height / scale) - 230);
        } catch (e) {}
        cardsScroll.style = `max-height: ${cardsMaxHeight}px;`;
        if (cardsScroll.set_child) cardsScroll.set_child(cardsSection.actor);
        else cardsScroll.add_actor(cardsSection.actor);
        const cardsWrapper = new PopupMenu.PopupMenuSection();
        cardsWrapper.actor.add_child(cardsScroll);
        menu.addMenuItem(cardsWrapper);

        // Scrollposition über den Neuaufbau hinweg halten (das Menü wird bei neuen Daten neu gebaut)
        const cardsAdj = cardsScroll.vadjustment ?? cardsScroll.vscroll?.adjustment;
        this._cardsAdj = cardsAdj ?? null;
        if (cardsAdj) {
            const wanted = this._cardsScrollValue || 0;
            let restoring = wanted > 0;
            cardsAdj.connect('changed', () => {
                if (!restoring || cardsAdj.upper - cardsAdj.page_size <= 0) return;
                restoring = false;
                cardsAdj.value = Math.min(wanted, cardsAdj.upper - cardsAdj.page_size);
            });
            cardsAdj.connect('notify::value', () => {
                if (!restoring) this._cardsScrollValue = cardsAdj.value;
            });
        }

        const isDarkMode = (this._interfaceSettings && this._interfaceSettings.get_string('color-scheme') === 'prefer-dark');

        let textColor, graphDownColor, graphUpColor, graphBgColor, cardBorderColor, cardBgColor;

        if (isDarkMode) {
            textColor = this._getStr('dropdown-dark-text-color', '#f6f6f6');
            graphDownColor = this._getStr('dropdown-dark-graph-color-download',
                             this._getStr('dropdown-graph-color-download', '#3584e4'));
            graphUpColor = this._getStr('dropdown-dark-graph-color-upload',
                           this._getStr('dropdown-graph-color-upload', '#33d17a'));
            graphBgColor = this._getStr('dropdown-dark-graph-bg-color', '#00000040');
            cardBorderColor = this._getStr('dropdown-dark-card-border-color', '#ffffff25');
            cardBgColor = this._getStr('dropdown-dark-card-bg-color', '#00000000');
        } else {
            textColor = this._getStr('menu-text-color', '#1a1a1a');
            graphDownColor = this._getStr('dropdown-graph-color-download',
                             this._getStr('graph-color-download', '#3584e4'));
            graphUpColor = this._getStr('dropdown-graph-color-upload',
                           this._getStr('graph-color-upload', '#33d17a'));
            graphBgColor = this._getStr('dropdown-graph-bg-color', '#00000018');
            cardBorderColor = this._getStr('dropdown-card-border-color', '#00000022');
            cardBgColor = this._getStr('dropdown-card-bg-color', '#00000000');
        }

        const hexToCssColor = (hex) => {
            if (!hex || hex === 'transparent' || hex === 'none') return 'transparent';
            const h = hex.trim();
            if (h.startsWith('#') && h.length === 9) {
                const r = parseInt(h.slice(1, 3), 16);
                const g = parseInt(h.slice(3, 5), 16);
                const b = parseInt(h.slice(5, 7), 16);
                const a = (parseInt(h.slice(7, 9), 16) / 255.0).toFixed(2);
                return `rgba(${r}, ${g}, ${b}, ${a})`;
            }
            return h;
        };

        const cssCardBorder = hexToCssColor(cardBorderColor);
        const cssCardBg = hexToCssColor(cardBgColor);

        const showDropdownGraphs = this._getBool('show-dropdown-graphs', true);
        const showHoverPopout = this._getBool('show-hover-popout', true);
        const hoverDimHex = isDarkMode
            ? this._getStr('dropdown-dark-hover-dim-color', '#ffffff20')
            : this._getStr('dropdown-hover-dim-color', '#00000025');
        const showUptime = this._getBool('show-uptime', true);
        const showGatewayIp = this._getBool('show-gateway-ip', true);
        const showIfaceUptime = this._getBool('show-iface-uptime', true);
        const unitMode = this._getStr('unit-display', 'both');
        const unitFmt = this._getStr('bar-unit-format', 'compact');

        const styleTitle = `color: ${textColor}; font-weight: 800; font-size: 13px;`;
        const styleSection = `color: ${textColor}; font-weight: bold; font-size: 12px;`;
        const styleNormal = `color: ${textColor}; font-size: 11px;`;

        const connections = (data && data.connections && data.connections.length > 0)
            ? data.connections
            : [{
                name: this._getStr('connection-name', 'Gateway'),
                host: this._getStr('host', '192.0.2.1'),
                aggregated_name: this._getStr('aggregated-name', 'Load-Balancer Gesamt'),
                total: null,
                interfaces: []
            }];

        connections.forEach((conn, cIdx) => {
            // Klick-/Hover-Handler und Aktualisierungen brauchen immer den neuesten Stand
            const connOf = d => d?.connections?.[cIdx] ?? conn;
            const curConn = () => connOf(this._lastData);
            const cardItem = new PopupMenu.PopupBaseMenuItem({
                reactive: false,
                can_focus: false,
                style_class: 'snmpbar-card-item',
            });

            const cardBox = new St.BoxLayout({
                style_class: 'snmpbar-card-box',
                vertical: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                style: `border: 1px solid ${cssCardBorder}; background-color: ${cssCardBg}; border-radius: 8px; padding: 10px 12px; margin: 4px 6px; min-width: 380px;`,
            });

            // 1. Header (Verbindungsname, Host & Uptime)
            const titleRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
            const isLocalConn = conn.is_local || ['localhost', 'local', '127.0.0.1'].includes(String(conn.host).toLowerCase());
            const hostIcon = new St.Icon({
                icon_name: isLocalConn ? 'computer-symbolic' : 'network-server-symbolic',
                icon_size: 16,
                style: `margin-right: 8px; color: ${textColor};`,
            });
            const titleText = (showGatewayIp && conn.host)
                ? `${conn.name} (${conn.host})`
                : conn.name;
            const headerLabel = new St.Label({
                text: titleText,
                style: styleTitle,
            });
            titleRow.add_child(hostIcon);
            titleRow.add_child(headerLabel);
            cardBox.add_child(titleRow);

            if (showUptime) {
                const uptimeRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'margin-left: 24px; margin-top: 2px; margin-bottom: 4px;',
                });
                const uptimeIcon = new St.Icon({
                    icon_name: 'preferences-system-time-symbolic',
                    icon_size: 12,
                    style: `margin-right: 5px; color: ${textColor}; opacity: 0.7;`,
                });
                const uptimeLabel = new St.Label({
                    text: conn.uptime_formatted || '',
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.85; font-weight: 500;`,
                });
                uptimeRow.add_child(uptimeIcon);
                uptimeRow.add_child(uptimeLabel);
                cardBox.add_child(uptimeRow);
                const showUptimeRow = c => {
                    uptimeLabel.text = c.uptime_formatted || '';
                    uptimeRow.visible = !!c.uptime_formatted;
                    titleRow.style = c.uptime_formatted ? '' : 'margin-bottom: 6px;';
                };
                showUptimeRow(conn);
                live(d => showUptimeRow(connOf(d)));
            } else {
                titleRow.style = 'margin-bottom: 6px;';
            }

            {
                const errorColor = isDarkMode ? '#f66151' : '#c01c28';
                const errorRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'margin-left: 24px; margin-top: 2px; margin-bottom: 4px;',
                });
                errorRow.add_child(new St.Icon({
                    icon_name: 'dialog-warning-symbolic',
                    icon_size: 12,
                    style: `margin-right: 5px; color: ${errorColor};`,
                }));
                const errorLabel = new St.Label({
                    text: conn.error || '',
                    style: `color: ${errorColor}; font-size: 11px; font-weight: 600;`,
                });
                errorRow.add_child(errorLabel);
                const showError = c => {
                    errorLabel.text = c.error || '';
                    errorRow.visible = !!c.error;
                };
                showError(conn);
                live(d => showError(connOf(d)));
                cardBox.add_child(errorRow);
            }

            // 1. Lokale Speedtest-Telemetrie (Heimat-Gateway)
            if (cIdx === 0) {
                if (this._isSpeedtesting) {
                    const stRow = new St.BoxLayout({
                        vertical: false,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: 'margin-left: 24px; margin-top: 1px; margin-bottom: 4px;',
                    });
                    const stIcon = new St.Icon({
                        icon_name: 'emblem-synchronizing-symbolic',
                        icon_size: 12,
                        style: `margin-right: 5px; color: ${isDarkMode ? '#3584e4' : '#1c71d8'};`,
                    });
                    const stLabel = new St.Label({
                        text: 'Speedtest: Messung läuft... (~15-20s)',
                        style: `color: ${isDarkMode ? '#3584e4' : '#1c71d8'}; font-size: 11px; font-weight: 600;`,
                    });
                    stRow.add_child(stIcon);
                    stRow.add_child(stLabel);
                    cardBox.add_child(stRow);
                } else if (this._speedtestResult && this._speedtestResult.status === 'ok') {
                    const st = this._speedtestResult;
                    const stRow = new St.BoxLayout({
                        vertical: false,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: 'margin-left: 24px; margin-top: 1px; margin-bottom: 4px;',
                        reactive: true,
                        can_focus: true,
                        track_hover: true,
                    });
                    const stIcon = new St.Icon({
                        icon_name: 'speedometer-symbolic',
                        icon_size: 12,
                        style: `margin-right: 5px; color: ${textColor}; opacity: 0.7;`,
                    });
                    const stLabel = new St.Label({
                        text: `Speedtest: ${this._speedtestText(st)}`,
                        style: `color: ${textColor}; font-size: 11px; opacity: 0.85; font-weight: 500;`,
                    });
                    live(() => { stLabel.text = `Speedtest: ${this._speedtestText(this._speedtestResult)}`; });
                    stRow.add_child(stIcon);
                    stRow.add_child(stLabel);

                    stRow.connect('enter-event', () => { stRow.opacity = 200; });
                    stRow.connect('leave-event', () => { stRow.opacity = 255; });
                    stRow.connect('button-press-event', () => {
                        this._runSpeedtest();
                        return Clutter.EVENT_STOP;
                    });

                    cardBox.add_child(stRow);
                }
            }

            // 2. ORB-Hardware-Sensor Telemetrie (Heimat- und Remote-Gateways)
            const sensorKey = conn.id || (conn.orb && (conn.orb.orb_id || conn.orb.name)) || conn.orb_name;
            const isOrbTesting = this._orbTestingSensors && this._orbTestingSensors.has(sensorKey);

            if (isOrbTesting) {
                const orbStRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'margin-left: 24px; margin-top: 1px; margin-bottom: 4px;',
                });
                const orbStIcon = new St.Icon({
                    icon_name: 'emblem-synchronizing-symbolic',
                    icon_size: 12,
                    style: `margin-right: 5px; color: ${isDarkMode ? '#3584e4' : '#1c71d8'};`,
                });
                const orbStLabel = new St.Label({
                    text: 'Orbspeed: Messung läuft... (~15s)',
                    style: `color: ${isDarkMode ? '#3584e4' : '#1c71d8'}; font-size: 11px; font-weight: 600;`,
                });
                orbStRow.add_child(orbStIcon);
                orbStRow.add_child(orbStLabel);
                cardBox.add_child(orbStRow);
            } else if (conn.orb || conn.orb_name) {
                const orbSt = this._getOrbSpeedResult(conn);
                if (orbSt && orbSt.download_mbps != null) {
                    const orbStRow = new St.BoxLayout({
                        vertical: false,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: 'margin-left: 24px; margin-top: 1px; margin-bottom: 4px;',
                        reactive: true,
                        can_focus: true,
                        track_hover: true,
                    });
                    const orbStIcon = new St.Icon({
                        icon_name: 'speedometer-symbolic',
                        icon_size: 12,
                        style: `margin-right: 5px; color: ${textColor}; opacity: 0.7;`,
                    });
                    const orbStLabel = new St.Label({
                        text: `Orbspeed: ${this._speedtestText(orbSt)}`,
                        style: `color: ${textColor}; font-size: 11px; opacity: 0.85; font-weight: 500;`,
                    });
                    live(d => { orbStLabel.text = `Orbspeed: ${this._speedtestText(this._getOrbSpeedResult(connOf(d)))}`; });
                    orbStRow.add_child(orbStIcon);
                    orbStRow.add_child(orbStLabel);

                    orbStRow.connect('enter-event', () => { orbStRow.opacity = 200; });
                    orbStRow.connect('leave-event', () => { orbStRow.opacity = 255; });
                    orbStRow.connect('button-press-event', () => {
                        this._triggerOrbSpeedtest(curConn());
                        return Clutter.EVENT_STOP;
                    });

                    cardBox.add_child(orbStRow);
                }
            }

            // 3. ORB-Telemetriezeile im Gateway-Kopf (unter Uptime bzw. Speedtest / Orbspeed)
            if (conn.orb && conn.orb.score != null) {
                const orb = conn.orb;
                const orbRow = new St.BoxLayout({
                    vertical: false,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'margin-left: 24px; margin-top: 1px; margin-bottom: 6px;',
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                });

                // Gesamt-Score Pill (exakt bündig zur optischen Außenkante der Icons darüber)
                const scoreLook = o => {
                    const val = typeof o.score === 'number' ? o.score : parseInt(o.score, 10);
                    let bg = isDarkMode ? 'rgba(51, 209, 122, 0.2)' : 'rgba(38, 162, 105, 0.15)';
                    let fg = isDarkMode ? '#33d17a' : '#26a269';
                    if (val < 70) {
                        bg = isDarkMode ? 'rgba(246, 97, 81, 0.2)' : 'rgba(192, 28, 40, 0.15)';
                        fg = isDarkMode ? '#f66151' : '#c01c28';
                    } else if (val < 85) {
                        bg = isDarkMode ? 'rgba(248, 228, 92, 0.2)' : 'rgba(198, 120, 0, 0.15)';
                        fg = isDarkMode ? '#f8e45c' : '#b36b00';
                    }
                    return {
                        text: !isNaN(val) ? String(val) : '--',
                        style: `background-color: ${bg}; color: ${fg}; font-weight: bold; font-size: 10px; border-radius: 4px; padding: 1px 4px; margin-right: 8px;`,
                    };
                };
                const scoreBadge = new St.Label(scoreLook(orb));
                orbRow.add_child(scoreBadge);

                // 1. Thunderbolt (Responsiveness)
                const respIcon = new St.Icon({
                    icon_name: 'thunderbolt-symbolic',
                    icon_size: 11,
                    style: `margin-right: 3px; color: ${textColor}; opacity: 0.8;`,
                });
                const respLbl = new St.Label({
                    text: `${orb.responsiveness != null ? orb.responsiveness : '--'} Responsiveness`,
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.85; margin-right: 8px;`,
                });
                orbRow.add_child(respIcon);
                orbRow.add_child(respLbl);

                // Separator
                const sep1 = new St.Label({
                    text: '· ',
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.5; margin-right: 6px;`,
                });
                orbRow.add_child(sep1);

                // 2. Security-High (Zuverlässigkeit)
                const relIcon = new St.Icon({
                    icon_name: 'security-high-symbolic',
                    icon_size: 11,
                    style: `margin-right: 3px; color: ${textColor}; opacity: 0.8;`,
                });
                const relLbl = new St.Label({
                    text: `${orb.reliability != null ? orb.reliability : '--'} Zuverlässigkeit`,
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.85; margin-right: 8px;`,
                });
                orbRow.add_child(relIcon);
                orbRow.add_child(relLbl);

                // Separator
                const sep2 = new St.Label({
                    text: '· ',
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.5; margin-right: 6px;`,
                });
                orbRow.add_child(sep2);

                // 3. Speedometer (Speed)
                const spdIcon = new St.Icon({
                    icon_name: 'speedometer-symbolic',
                    icon_size: 11,
                    style: `margin-right: 3px; color: ${textColor}; opacity: 0.8;`,
                });
                const spdLbl = new St.Label({
                    text: `${orb.speed != null ? orb.speed : '--'} Speed`,
                    style: `color: ${textColor}; font-size: 11px; opacity: 0.85;`,
                });
                orbRow.add_child(spdIcon);
                orbRow.add_child(spdLbl);

                live(d => {
                    const o = connOf(d).orb;
                    const look = scoreLook(o);
                    scoreBadge.text = look.text;
                    scoreBadge.style = look.style;
                    respLbl.text = `${o.responsiveness ?? '--'} Responsiveness`;
                    relLbl.text = `${o.reliability ?? '--'} Zuverlässigkeit`;
                    spdLbl.text = `${o.speed ?? '--'} Speed`;
                });

                // Hover-Effekt und Klick-Ausführung für Speedtest
                orbRow.connect('enter-event', () => { orbRow.opacity = 200; });
                orbRow.connect('leave-event', () => { orbRow.opacity = 255; });
                orbRow.connect('button-press-event', () => {
                    this._triggerOrbSpeedtest(curConn());
                    return Clutter.EVENT_STOP;
                });

                cardBox.add_child(orbRow);
            }

            // 2. Aggregierte Gesamtleistung (nur wenn aktiv oder standardmäßig bei mehr als 1 Interface)
            const ifaces = conn.interfaces || [];
            const showAggregated = typeof conn.show_aggregated === 'boolean'
                ? conn.show_aggregated
                : (ifaces.length > 1);

            if (showAggregated && ifaces.length > 0) {
                const total = conn.total;
                const totalKey = `${conn.id || 'conn_1'}:total`;
                const totalHist = this._getOrCreateHistory(totalKey);

                const lbContainer = new St.BoxLayout({
                    vertical: true,
                    style: 'margin-top: 4px; margin-bottom: 8px;',
                });

                // Titel
                const lbTitle = new St.Label({
                    text: conn.aggregated_name || 'Load-Balancer Gesamt',
                    style: styleSection,
                });
                lbContainer.add_child(lbTitle);

                // Großer Graph über den Werten
                if (showDropdownGraphs) {
                    const totalGraph = new SparklineGraph(320, 36);
                    totalGraph.setColors(graphDownColor, graphUpColor, graphBgColor);
                    totalGraph.setHoverDimColor(hoverDimHex);
                    totalGraph.setHistory(totalHist.rx, totalHist.tx);
                    live(() => totalGraph.setHistory(totalHist.rx, totalHist.tx));
                    totalGraph.reactive = true;
                    totalGraph.track_hover = true;

                    if (showHoverPopout) {
                        totalGraph.connect('enter-event', () => {
                            totalGraph.setHovered(true);
                            this._showHoverSidecar(curConn(), null, totalGraph, totalHist, isDarkMode);
                            return Clutter.EVENT_PROPAGATE;
                        });
                        totalGraph.connect('leave-event', () => {
                            totalGraph.setHovered(false);
                            this._hideHoverSidecar();
                            return Clutter.EVENT_PROPAGATE;
                        });
                    }

                    totalGraph.connect('button-press-event', () => {
                        const activeIface = (curConn().interfaces || []).find(i => i.is_up && i.external_ip);
                        const ipToCopy = activeIface ? activeIface.external_ip : (curConn().host || null);
                        if (ipToCopy) {
                            this._copyToClipboard(ipToCopy, 'IP kopiert');
                        } else {
                            try {
                                showOsd('network-offline-symbolic', 'Keine IP vorhanden');
                            } catch (e) {}
                        }
                        return Clutter.EVENT_STOP;
                    });

                    lbContainer.add_child(totalGraph);
                }

                // Ratenzeile gemäß unit-display & bar-unit-format
                const totalFmt = this._formatText(total, unitMode, unitFmt);
                const lbRatesLabel = new St.Label({
                    text: totalFmt.combined,
                    style: styleNormal,
                });
                lbContainer.add_child(lbRatesLabel);
                live(d => { lbRatesLabel.text = this._formatText(connOf(d).total, unitMode, unitFmt).combined; });

                cardBox.add_child(lbContainer);
            }

            // 3. Schnittstellen dieser Verbindung
            const ifacesContainer = new St.BoxLayout({
                vertical: true,
                style: 'margin-top: 4px;',
            });

            const ifacesTitle = new St.Label({
                text: 'Schnittstellen',
                style: styleSection,
            });
            ifacesContainer.add_child(ifacesTitle);

            if (ifaces.length === 0) {
                ifacesContainer.add_child(new St.Label({
                    text: '  Keine Schnittstellen konfiguriert',
                    style: styleNormal,
                }));
            } else {
                ifaces.forEach((iface, iIdx) => {
                    const ifaceOf = d => connOf(d).interfaces?.[iIdx] ?? iface;
                    const curIface = () => ifaceOf(this._lastData);
                    const ifaceKey = `${conn.id || 'conn_1'}:${iface.index}`;
                    const ifaceHist = this._getOrCreateHistory(ifaceKey);

                    const singleIfaceBox = new St.BoxLayout({
                        vertical: true,
                        style: 'margin-top: 6px; margin-bottom: 4px;',
                    });

                    // Kopfzeile: Icon + Name + Status {Online}/{Offline}
                    const topRow = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
                    const icon = new St.Icon({
                        icon_name: iface.icon || 'network-wired-symbolic',
                        icon_size: 14,
                        style: `margin-right: 6px; color: ${textColor};`,
                    });
                    const nameLabel = new St.Label({
                        text: `${iface.name} `,
                        style: `font-weight: 600; color: ${textColor}; font-size: 12px;`,
                    });
                    const statusLook = i => {
                        const color = i.is_up
                            ? (isDarkMode ? '#33d17a' : '#26a269')
                            : (isDarkMode ? '#f66151' : '#c01c28');
                        return {
                            text: i.is_up ? '{Online}' : '{Offline}',
                            style: `font-weight: bold; color: ${color}; font-size: 11px;`,
                        };
                    };
                    const statusLabel = new St.Label(statusLook(iface));
                    live(d => {
                        const look = statusLook(ifaceOf(d));
                        statusLabel.text = look.text;
                        statusLabel.style = look.style;
                    });
                    topRow.add_child(icon);
                    topRow.add_child(nameLabel);
                    topRow.add_child(statusLabel);

                    {
                        const warnIcon = new St.Icon({
                            icon_name: 'dialog-warning-symbolic',
                            icon_size: 13,
                            style: `color: ${isDarkMode ? '#f66151' : '#c01c28'}; margin-left: 6px;`,
                        });
                        topRow.add_child(warnIcon);
                        warnIcon.visible = !!iface.has_threat;
                        live(d => { warnIcon.visible = !!ifaceOf(d).has_threat; });
                    }

                    if (showIfaceUptime) {
                        const ifaceUptimeLabel = new St.Label({
                            text: '',
                            style: `color: ${textColor}; font-size: 11px; opacity: 0.75; margin-left: 4px;`,
                        });
                        topRow.add_child(ifaceUptimeLabel);
                        const showIfaceTime = i => {
                            const shown = !!(i.is_up && i.uptime_str);
                            ifaceUptimeLabel.text = shown ? ` (${i.uptime_str})` : '';
                            ifaceUptimeLabel.visible = shown;
                        };
                        showIfaceTime(iface);
                        live(d => showIfaceTime(ifaceOf(d)));
                    }

                    singleIfaceBox.add_child(topRow);

                    // Großer Graph über den Schnittstellenwerten
                    if (showDropdownGraphs && iface.show_graph !== false) {
                        const ifaceGraph = new SparklineGraph(320, 28);
                        ifaceGraph.setColors(graphDownColor, graphUpColor, graphBgColor);
                        ifaceGraph.setHoverDimColor(hoverDimHex);
                        ifaceGraph.setHistory(ifaceHist.rx, ifaceHist.tx);
                        live(() => ifaceGraph.setHistory(ifaceHist.rx, ifaceHist.tx));
                        ifaceGraph.reactive = true;
                        ifaceGraph.track_hover = true;

                        if (showHoverPopout) {
                            ifaceGraph.connect('enter-event', () => {
                                ifaceGraph.setHovered(true);
                                this._showHoverSidecar(curConn(), curIface(), ifaceGraph, ifaceHist, isDarkMode);
                                return Clutter.EVENT_PROPAGATE;
                            });
                            ifaceGraph.connect('leave-event', () => {
                                ifaceGraph.setHovered(false);
                                this._hideHoverSidecar();
                                return Clutter.EVENT_PROPAGATE;
                            });
                        }

                        ifaceGraph.connect('button-press-event', () => {
                            const i = curIface();
                            const ipToCopy = i.external_ip || (i.ip_type === 'Lokal' ? i.index : null);
                            if (ipToCopy) {
                                this._copyToClipboard(ipToCopy, 'IP kopiert');
                            } else {
                                try {
                                    showOsd('network-offline-symbolic', 'Keine externe IP vorhanden');
                                } catch (e) {}
                            }
                            return Clutter.EVENT_STOP;
                        });

                        singleIfaceBox.add_child(ifaceGraph);
                    }

                    // Zahlenzeile gemäß unit-display & bar-unit-format
                    const ifaceFmt = this._formatText(iface, unitMode, unitFmt);
                    const ifaceRatesLabel = new St.Label({
                        text: ifaceFmt.combined,
                        style: styleNormal,
                    });
                    singleIfaceBox.add_child(ifaceRatesLabel);
                    live(d => { ifaceRatesLabel.text = this._formatText(ifaceOf(d), unitMode, unitFmt).combined; });

                    ifacesContainer.add_child(singleIfaceBox);
                });
            }

            cardBox.add_child(ifacesContainer);
            cardItem.add_child(cardBox);
            cardsSection.addMenuItem(cardItem);
        });

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 4. Aktionen (mit konsistenten minimalistischen Symbol-Icons)
        const speedtestLabel = this._isSpeedtesting
            ? 'Speedtest läuft... (~15-20s)'
            : 'Speedtest auf diesem Gerät durchführen';
        const speedtestIcon = this._isSpeedtesting
            ? 'emblem-synchronizing-symbolic'
            : 'speedometer-symbolic';
        this._speedtestMenuItem = new PopupMenu.PopupImageMenuItem(speedtestLabel, speedtestIcon);
        if (this._isSpeedtesting) {
            this._speedtestMenuItem.set_reactive(false);
        } else {
            this._speedtestMenuItem.connect('activate', () => this._runSpeedtest());
        }
        menu.addMenuItem(this._speedtestMenuItem);

        if (this._updateStatus?.updateAvailable) {
            const updItem = new PopupMenu.PopupImageMenuItem(
                `Update v${this._updateStatus.remoteVersionName} verfügbar – Einstellungen öffnen`,
                'software-update-available-symbolic');
            updItem.connect('activate', () => this.openPreferences());
            menu.addMenuItem(updItem);
        }

        if (this._secretsLocked && this._secretsMissing) {
            const lockedItem = new PopupMenu.PopupImageMenuItem(
                'Schlüsselbund gesperrt – Zugangsdaten nicht verfügbar', 'dialog-password-symbolic');
            lockedItem.set_reactive(false);
            menu.addMenuItem(lockedItem);
        }

        const prefsItem = new PopupMenu.PopupImageMenuItem('Einstellungen...', 'preferences-system-symbolic');
        prefsItem.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefsItem);
        this._menuSignature = this._menuStructure(data);
    }

    _schedulePoll(delaySeconds = 3) {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = null;
        }

        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySeconds, () => {
            this._pollNow();
            const interval = this._getInt('refresh-interval', 3);
            this._schedulePoll(Math.max(1, interval));
            return GLib.SOURCE_REMOVE;
        });
    }

    _pollNow() {
        if (this._isPolling || !this._settings) return;
        this._isPolling = true;

        // Schlüsselbund noch nicht geladen bzw. gesperrt: regelmäßig (60 s) dialogfrei neu prüfen
        const stale = (GLib.get_monotonic_time() - this._secretsCheckedAt) > 60 * 1000000;
        if (!this._secretsLoaded || (this._secretsLocked && stale)) {
            this._refreshSecrets().then(() => {
                if (this._settings) this._runPoll();
                else this._isPolling = false;
            });
            return;
        }
        this._runPoll();
    }

    _runPoll() {
        let conns;
        try {
            conns = JSON.parse(this._getStr('connections-json', '[]'));
        } catch (e) {
            conns = [];
        }
        if (!Array.isArray(conns) || conns.length === 0) {
            conns = [{
                id: 'conn_1',
                name: this._getStr('connection-name', 'Gateway'),
                aggregated_name: this._getStr('aggregated-name', 'Load-Balancer Gesamt'),
                host: this._getStr('host', '192.0.2.1'),
                version: this._getStr('snmp-version', 'v2c'),
                interfaces: JSON.parse(this._getStr('interfaces-json', '[]')),
                community: this._getStr('community', '')
            }];
        }

        // Zugangsdaten nur im Speicher zusammensetzen und per stdin ans Backend geben (nie per argv)
        let missing = false;
        for (const c of conns) {
            if (c.version === 'v3') {
                c.v3_auth_pass = this._secretOrLegacy(Secrets.v3AuthKey(c.id));
                c.v3_priv_pass = this._secretOrLegacy(Secrets.v3PrivKey(c.id));
                delete c.community;
                if (!c.v3_auth_pass) missing = true;
                continue;
            }
            const comm = this._secretOrLegacy(Secrets.communityKey(c.id), c.community || '');
            if (!comm) missing = true;
            c.community = comm || 'public';
        }
        this._secretsMissing = missing && this._secretsLocked;

        const enableRep = this._getBool('enable-ip-reputation', true) ? 'true' : 'false';
        const payload = JSON.stringify({
            connections: conns,
            apivoid_key: this._secretOrLegacy(Secrets.KEY_APIVOID, this._getStr('apivoid-api-key', '')),
            orb_token: this._getOrbToken(),
        });
        const orbTimespan = this._getStr('orb-timespan', '24h');

        try {
            const proc = Gio.Subprocess.new(
                ['/usr/bin/python3', this._backendScript, '--connections', enableRep, orbTimespan],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );

            proc.communicate_utf8_async(payload, null, (source, res) => {
                this._isPolling = false;
                try {
                    const [, stdout] = source.communicate_utf8_finish(res);
                    if (stdout && this._indicator) {
                        const data = JSON.parse(stdout);
                        this._updateUi(data);
                    }
                } catch (e) {
                    console.warn(`[snmpbar] Fehler beim Verarbeiten von SNMP-Daten: ${e}`);
                }
            });
        } catch (err) {
            this._isPolling = false;
            console.error(`[snmpbar] Konnte Backend nicht starten: ${err}`);
        }
    }

    _updateUi(data) {
        if (!this._indicator) return;
        this._applyLayoutClasses();

        if (data && data.last_speedtest) {
            this._speedtestResult = data.last_speedtest;
        } else if (!this._speedtestResult) {
            const savedSt = this._getStr('speedtest-result', '');
            if (savedSt) {
                try {
                    this._speedtestResult = JSON.parse(savedSt);
                } catch (e) {}
            }
        }

        if (!this._orbSpeedResults || Object.keys(this._orbSpeedResults).length === 0) {
            const savedOrb = this._getStr('orb-speedtest-results', '');
            if (savedOrb) {
                try {
                    this._orbSpeedResults = JSON.parse(savedOrb);
                } catch (e) {}
            }
        }

        if (!data || data.status !== 'ok') {
            this._downLabel.set_text('↓  Offline');
            this._upLabel.set_text('↑  Offline');
            // Mit Daten aufbauen, wenn es etwas zu melden gibt (z. B. SNMPv3-Anmeldung abgelehnt)
            this._buildMenu(data?.connections?.some(c => c.error) ? data : null);
            return;
        }

        const connections = data.connections || [];
        if (connections.length === 0) return;

        // Historien puffern
        connections.forEach(conn => {
            const totalKey = `${conn.id || 'conn_1'}:total`;
            this._pushSample(totalKey, conn.total.rx_bps, conn.total.tx_bps);

            conn.interfaces.forEach(iface => {
                const ifaceKey = `${conn.id || 'conn_1'}:${iface.index}`;
                this._pushSample(ifaceKey, iface.rx_bps, iface.tx_bps);
            });
        });

        // Top-Bar Quelle ermitteln
        const topbarSource = this._getStr('topbar-source', 'total');
        const primaryConn = connections[0];
        let targetMetric = primaryConn.total;

        if (topbarSource !== 'total') {
            for (const conn of connections) {
                const found = conn.interfaces.find(i => `if_${i.index}` === topbarSource || String(i.index) === topbarSource);
                if (found) {
                    targetMetric = found;
                    break;
                }
            }
        }

        const showNumbers = this._getBool('show-numbers', true);
        const showGraph = this._getBool('show-graph', true);
        const unitMode = this._getStr('unit-display', 'both');
        const unitFmt = this._getStr('bar-unit-format', 'compact');

        this._labelBox.visible = showNumbers;
        this._sparkline.visible = showGraph;

        if (showGraph) {
            this._sparkline.addSample(targetMetric.rx_bps, targetMetric.tx_bps);
        }

        if (showNumbers) {
            const fmt = this._formatText(targetMetric, unitMode, unitFmt);
            this._downLabel.set_text(fmt.down);
            this._upLabel.set_text(fmt.up);
        }

        this._buildMenu(data);
    }
}

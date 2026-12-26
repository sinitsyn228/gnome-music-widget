import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BUS_NAME = 'org.mpris.MediaPlayer2.spotify';
const OBJ_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const MARGIN = 24;
const BAR_HEIGHT = 6;
const MORPH_MS = 250;
const SEEK_BLEND_US = 200000;
// after a seek or a track change, replies this far off are considered stale
const STALE_HOLD_US = 1500000;
const STALE_DIFF_US = 2000000;

// glyphs on a 16x16 grid. Shapes are cores: they are filled and stroked with a
// round join, so the visible outline is GLYPH radius bigger with rounded corners
// play/pause: two quads per state (left, right)
const PLAY_RADIUS = 1;
const PLAY_SHAPE = [
    [[4.2, 2.9], [8.8, 5.45], [8.8, 10.55], [4.2, 13.1]],
    [[8.8, 5.45], [13.4, 8], [13.4, 8], [8.8, 10.55]],
];
const PAUSE_SHAPE = [
    [[4, 2.6], [6, 2.6], [6, 13.4], [4, 13.4]],
    [[10, 2.6], [12, 2.6], [12, 13.4], [10, 13.4]],
];
const SKIP_RADIUS = 0.7;
const FORWARD_SHAPE = [
    [[1.5, 4.5], [7.7, 8], [1.5, 11.5]],
    [[8.3, 4.5], [14.5, 8], [8.3, 11.5]],
];
const BACKWARD_SHAPE = FORWARD_SHAPE.map(poly => poly.map(([x, y]) => [16 - x, y]));

function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="${PLAYER_IFACE}">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="PlayPause"/>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="read"/>
  </interface>
</node>`);

// microseconds -> m:ss
function formatTime(us) {
    const s = Math.floor(us / 1000000);
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export default class MusicWidgetExtension extends Extension {
    enable() {
        this._proxy = null;
        this._propsId = 0;
        this._tickId = 0;
        this._proxyCancellable = null;
        this._positionCancellable = null;
        this._artCancellable = null;
        this._artUrl = null;
        this._trackKey = null;
        this._trackId = null;
        this._length = 0;
        this._ticker = null;
        this._morphTimeline = null;
        this._morph = 0;
        this._morphTarget = null;
        this._grab = null;
        this._dragFraction = null;
        this._blend = null;
        this._shown = 0;
        this._shownPath = null;
        this._resetPosition();
        this._buttons = [];
        this._session = new Soup.Session({timeout: 15});

        this._build();
        Main.layoutManager._backgroundGroup.add_child(this._card);

        this._monId = Main.layoutManager.connect('monitors-changed', () => this._place());
        this._workareasId = global.display.connect('workareas-changed', () => this._place());

        this._watchId = Gio.bus_watch_name(
            Gio.BusType.SESSION, BUS_NAME, Gio.BusNameWatcherFlags.NONE,
            () => this._onAppeared(), () => this._onVanished());
    }

    disable() {
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._drop();
        if (this._monId) {
            Main.layoutManager.disconnect(this._monId);
            this._monId = 0;
        }
        if (this._workareasId) {
            global.display.disconnect(this._workareasId);
            this._workareasId = 0;
        }
        this._session?.abort();
        this._session = null;
        for (const actor of [this._card, this._cover, this._title, this._artist, ...this._buttons])
            actor?.remove_all_transitions();
        this._buttons = [];
        this._card?.destroy();
        this._card = null;
        this._cover = null;
        this._placeholder = null;
        this._title = null;
        this._artist = null;
        this._playIcon = null;
        this._bar = null;
        this._elapsed = null;
        this._remaining = null;
    }

    // ---------- UI ----------

    _build() {
        this._card = new St.BoxLayout({
            style_class: 'music-widget-card',
            reactive: true,
            visible: false,
        });

        this._placeholder = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            style_class: 'music-widget-placeholder',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._cover = new St.Bin({
            style_class: 'music-widget-cover',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._placeholder,
        });
        this._card.add_child(this._cover);

        const info = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._card.add_child(info);

        const center = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        info.add_child(center);

        this._title = this._makeLabel('music-widget-title');
        this._artist = this._makeLabel('music-widget-artist');
        center.add_child(this._title);
        center.add_child(this._artist);

        const controls = new St.BoxLayout({
            style_class: 'music-widget-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });
        center.add_child(controls);
        const backward = this._makeGlyph(area => this._paintGlyph(area, BACKWARD_SHAPE, SKIP_RADIUS));
        controls.add_child(this._makeButton(backward, 'Previous'));
        this._playIcon = this._makeGlyph(area => this._paintPlayIcon(area));
        controls.add_child(this._makeButton(this._playIcon, 'PlayPause'));
        const forward = this._makeGlyph(area => this._paintGlyph(area, FORWARD_SHAPE, SKIP_RADIUS));
        controls.add_child(this._makeButton(forward, 'Next'));

        this._bar = new St.DrawingArea({
            style_class: 'music-widget-bar',
            reactive: true,
            x_expand: true,
        });
        this._bar.connect('repaint', area => this._paintBar(area));
        this._bar.connect('button-press-event', (actor, event) => this._startDrag(actor, event));
        this._bar.connect('motion-event', (actor, event) => this._drag(actor, event));
        this._bar.connect('button-release-event', (actor, event) => this._finishDrag(actor, event));
        this._bar.connect('notify::mapped', () => {
            if (!this._bar.mapped)
                this._cancelDrag();
            else
                this._showProgress();
            this._syncTicker();
        });
        info.add_child(this._bar);

        const times = new St.BoxLayout();
        this._elapsed = new St.Label({style_class: 'music-widget-time', x_expand: true});
        this._remaining = new St.Label({style_class: 'music-widget-time'});
        times.add_child(this._elapsed);
        times.add_child(this._remaining);
        info.add_child(times);
    }

    _makeLabel(styleClass) {
        const label = new St.Label({style_class: styleClass, x_expand: true});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return label;
    }

    _makeButton(icon, method) {
        const button = new St.Button({
            style_class: 'music-widget-button',
            child: icon,
            reactive: true,
            can_focus: false,
            track_hover: false,
        });
        button.set_pivot_point(0.5, 0.5);
        button.connect('notify::pressed', () => {
            const scale = button.pressed ? 0.85 : 1;
            button.ease({
                scale_x: scale,
                scale_y: scale,
                duration: button.pressed ? 100 : 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });
        button.connect('clicked', () => this._call(method));
        this._buttons.push(button);
        return button;
    }

    // ---------- glyphs ----------

    _makeGlyph(paint) {
        const area = new St.DrawingArea({style_class: 'music-widget-glyph'});
        area.connect('repaint', paint);
        return area;
    }

    _paintGlyph(area, polygons, radius) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        cr.scale(w / 16, h / 16);
        cr.setSourceRGBA(1, 1, 1, 1);
        // one path, so the shared edge of the play halves leaves no seam
        for (const polygon of polygons) {
            polygon.forEach(([x, y], i) => {
                if (i)
                    cr.lineTo(x, y);
                else
                    cr.moveTo(x, y);
            });
            cr.closePath();
        }
        cr.fillPreserve();
        cr.setLineWidth(2 * radius);
        cr.setLineJoin(1); // cairo.LineJoin.ROUND
        cr.stroke();
        cr.$dispose();
    }

    // ---------- play/pause morph ----------

    _paintPlayIcon(area) {
        const k = this._morph;
        this._paintGlyph(area, PLAY_SHAPE.map((quad, i) => quad.map(([x, y], j) => {
            const [px, py] = PAUSE_SHAPE[i][j];
            // the right half's inner edge lags vertically, so that the outline
            // stays straight while the rounded halves are still touching
            const ky = i === 1 && (j === 0 || j === 3) ? k * k : k;
            return [x + (px - x) * k, y + (py - y) * ky];
        })), PLAY_RADIUS);
    }

    _stopMorph() {
        this._morphTimeline?.stop();
        this._morphTimeline = null;
    }

    _setPlayIcon(playing) {
        const target = playing ? 1 : 0;
        if (target === this._morphTarget)
            return;
        const first = this._morphTarget === null;
        this._morphTarget = target;
        this._stopMorph();
        if (first || !this._playIcon.mapped) {
            this._morph = target;
            this._playIcon.queue_repaint();
            return;
        }
        const from = this._morph;
        const timeline = new Clutter.Timeline({actor: this._playIcon, duration: MORPH_MS});
        timeline.connect('new-frame', () => {
            this._morph = from + (target - from) * easeInOutCubic(timeline.get_progress());
            this._playIcon.queue_repaint();
        });
        timeline.connect('completed', () => {
            this._morph = target;
            this._playIcon.queue_repaint();
            this._morphTimeline = null;
        });
        this._morphTimeline = timeline;
        timeline.start();
    }

    _paintBar(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const bh = BAR_HEIGHT * scale;
        const r = bh / 2;
        const y = (h - bh) / 2;

        const pill = width => {
            cr.newSubPath();
            cr.arc(width - r, y + r, r, -Math.PI / 2, Math.PI / 2);
            cr.arc(r, y + r, r, Math.PI / 2, 3 * Math.PI / 2);
            cr.closePath();
        };

        cr.setSourceRGBA(1, 1, 1, 0.22);
        pill(w);
        cr.fill();

        const fraction = this._shown;
        if (fraction > 0) {
            cr.setSourceRGBA(1, 1, 1, 0.92);
            pill(Math.max(w * fraction, bh));
            cr.fill();
        }
        cr.$dispose();
    }

    _place() {
        if (!this._card || !Main.layoutManager.primaryMonitor)
            return;
        const wa = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        this._card.set_position(wa.x + MARGIN, wa.y + MARGIN);
    }

    // ---------- MPRIS ----------

    _onAppeared() {
        this._drop();
        const cancellable = new Gio.Cancellable();
        this._proxyCancellable = cancellable;
        new PlayerProxy(Gio.DBus.session, BUS_NAME, OBJ_PATH, (proxy, err) => {
            if (cancellable.is_cancelled())
                return;
            if (err) {
                logError(err);
                return;
            }
            this._proxy = proxy;
            this._propsId = proxy.connect('g-properties-changed', () => this._update());
            this._place();
            this._showCard();
            this._update();
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._readPosition();
                return GLib.SOURCE_CONTINUE;
            });
        }, cancellable);
    }

    _onVanished() {
        this._drop();
        this._hideCard();
    }

    _showCard() {
        this._card.remove_all_transitions();
        if (!this._card.visible) {
            this._card.opacity = 0;
            this._card.show();
        }
        this._card.ease({
            opacity: 255,
            duration: 250,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hideCard() {
        if (!this._card?.visible)
            return;
        this._card.ease({
            opacity: 0,
            duration: 250,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._card.hide(),
        });
    }

    _fadeSwap(actor, apply) {
        actor.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                apply();
                actor.ease({
                    opacity: 255,
                    duration: 200,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                });
            },
        });
    }

    _drop() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._proxyCancellable?.cancel();
        this._proxyCancellable = null;
        this._positionCancellable?.cancel();
        this._positionCancellable = null;
        this._artCancellable?.cancel();
        this._artCancellable = null;
        if (this._proxy && this._propsId)
            this._proxy.disconnect(this._propsId);
        this._propsId = 0;
        this._proxy = null;
        this._artUrl = null;
        this._trackKey = null;
        this._trackId = null;
        this._length = 0;
        this._cancelDrag();
        this._resetPosition();
        this._blend = null;
        this._stopMorph();
        this._morphTarget = null;
        this._syncTicker();
    }

    _update() {
        if (!this._proxy)
            return;
        const md = {};
        for (const [key, value] of Object.entries(this._proxy.Metadata ?? {}))
            md[key] = value.recursiveUnpack();

        const title = md['xesam:title'] ?? '';
        const artist = [md['xesam:artist'] ?? []].flat().join(', ');
        const playing = this._proxy.PlaybackStatus === 'Playing';
        const rate = this._proxy.Rate || 1;
        if (playing !== this._playing || rate !== this._rate) {
            // freeze the interpolated position before changing its speed
            this._basePosition = this._currentPosition();
            this._baseTime = GLib.get_monotonic_time();
            this._playing = playing;
            this._rate = rate;
        }
        this._trackId = md['mpris:trackid'] ?? null;
        this._length = Number(md['mpris:length'] ?? 0);

        const key = `${this._trackId}\n${title}\n${artist}`;
        if (key !== this._trackKey) {
            const first = this._trackKey === null;
            this._trackKey = key;
            // an in-flight reply belongs to the previous track
            this._positionCancellable?.cancel();
            this._cancelDrag();
            for (const [label, text] of [[this._title, title], [this._artist, artist]]) {
                if (first) {
                    label.remove_all_transitions();
                    label.opacity = 255;
                    label.text = text;
                } else {
                    this._fadeSwap(label, () => (label.text = text));
                }
            }
            if (!first) {
                this._holdUntil = GLib.get_monotonic_time() + STALE_HOLD_US;
                this._anchor(0, this._shown);
            }
        }

        this._setPlayIcon(playing);
        this._setArt(md['mpris:artUrl'] ?? '');
        this._showProgress();
        this._syncTicker();
        this._readPosition();
    }

    // ---------- position ----------

    _resetPosition() {
        this._basePosition = 0;
        this._baseTime = 0;
        this._rate = 1;
        this._playing = false;
        this._holdUntil = 0;
        this._synced = false;
    }

    _currentPosition() {
        let position = this._basePosition;
        if (this._playing)
            position += (GLib.get_monotonic_time() - this._baseTime) * this._rate;
        if (this._length > 0)
            position = Math.min(position, this._length);
        return Math.max(position, 0);
    }

    // where the bar belongs right now, ignoring any transition
    _target() {
        if (this._dragFraction !== null)
            return this._dragFraction;
        return this._length > 0 ? Math.min(this._currentPosition() / this._length, 1) : 0;
    }

    // what the bar has to show: the target plus the fading rest of a jump.
    // Fading the offset (not the start point) keeps the bar moving meanwhile.
    _fraction() {
        const target = this._target();
        if (!this._blend)
            return target;
        const t = (GLib.get_monotonic_time() - this._blend.start) / SEEK_BLEND_US;
        if (t >= 1) {
            this._blend = null;
            return target;
        }
        const fraction = target + this._blend.offset * (1 - easeInOutCubic(t));
        return Math.min(Math.max(fraction, 0), 1);
    }

    // ease the bar from `from` to the current target; call after changing the target
    _startBlend(from) {
        this._blend = from !== null && this._bar.mapped
            ? {offset: from - this._target(), start: GLib.get_monotonic_time()}
            : null;
    }

    _anchor(position, from) {
        this._basePosition = position;
        this._baseTime = GLib.get_monotonic_time();
        this._startBlend(from);
        this._showProgress();
        this._syncTicker();
    }

    _syncTicker() {
        const active = !!this._card?.visible && this._bar.mapped &&
            (this._blend !== null || (this._playing && this._length > 0));
        if (active && !this._ticker) {
            this._ticker = new Clutter.Timeline({actor: this._bar, duration: 1000});
            this._ticker.set_repeat_count(-1);
            this._ticker.connect('new-frame', () => {
                this._showProgress();
                this._syncTicker();
            });
            this._ticker.start();
        } else if (!active && this._ticker) {
            this._ticker.stop();
            this._ticker = null;
        }
    }

    _call(method) {
        this._proxy?.[`${method}Remote`]((_res, err) => {
            if (err)
                logError(err);
        });
    }

    _readPosition() {
        this._positionCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._positionCancellable = cancellable;
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, cancellable,
            (bus, res) => {
                try {
                    const reply = bus.call_finish(res);
                    if (cancellable.is_cancelled())
                        return;
                    const [value] = reply.recursiveUnpack();
                    const position = Number(value);
                    if (GLib.get_monotonic_time() < this._holdUntil &&
                        Math.abs(position - this._currentPosition()) > STALE_DIFF_US)
                        return;
                    this._holdUntil = 0;
                    // the very first reading is shown as is
                    this._anchor(position, this._synced ? this._fraction() : null);
                    this._synced = true;
                } catch (e) {
                    if (!cancellable.is_cancelled())
                        console.warn(`music-widget: position: ${e.message}`);
                }
            });
    }

    _showProgress() {
        const dragging = this._dragFraction !== null;
        const position = dragging ? this._dragFraction * this._length : this._currentPosition();
        const elapsed = formatTime(position);
        const remaining = `${formatTime(Math.max(this._length - position, 0))}`;
        if (this._elapsed.text !== elapsed)
            this._elapsed.text = elapsed;
        if (this._remaining.text !== remaining)
            this._remaining.text = remaining;

        this._shown = this._fraction();
        this._bar.queue_repaint();
    }

    // ---------- seeking ----------

    _fractionAt(actor, event) {
        const [ok, x] = actor.transform_stage_point(...event.get_coords());
        return ok ? Math.min(Math.max(x / actor.width, 0), 1) : null;
    }

    _startDrag(actor, event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const fraction = this._fractionAt(actor, event);
        if (fraction === null || this._grab || !this._proxy || this._length <= 0 ||
            !this._trackId || !GLib.Variant.is_object_path(this._trackId))
            return Clutter.EVENT_STOP;

        this._grab = global.stage.grab(actor);
        const from = this._fraction();
        this._dragFraction = fraction;
        this._startBlend(from);
        this._showProgress();
        this._syncTicker();
        return Clutter.EVENT_STOP;
    }

    _drag(actor, event) {
        if (!this._grab)
            return Clutter.EVENT_PROPAGATE;
        this._dragFraction = this._fractionAt(actor, event) ?? this._dragFraction;
        this._showProgress();
        return Clutter.EVENT_STOP;
    }

    _finishDrag(actor, event) {
        if (!this._grab || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const fraction = this._fractionAt(actor, event) ?? this._dragFraction;
        const target = Math.round(fraction * this._length);
        this._endGrab();
        this._positionCancellable?.cancel();
        this._holdUntil = GLib.get_monotonic_time() + STALE_HOLD_US;
        // the drag already put the bar there; a quick click's transition keeps running
        this._basePosition = target;
        this._baseTime = GLib.get_monotonic_time();
        this._showProgress();
        this._syncTicker();
        this._proxy?.SetPositionRemote(this._trackId, target, (_res, err) => {
            if (err)
                logError(err);
        });
        return Clutter.EVENT_STOP;
    }

    _endGrab() {
        this._grab?.dismiss();
        this._grab = null;
        this._dragFraction = null;
    }

    _cancelDrag() {
        if (!this._grab)
            return;
        const from = this._fraction();
        this._endGrab();
        this._startBlend(from);
        this._showProgress();
        this._syncTicker();
    }

    // ---------- cover ----------

    _setArt(url) {
        if (url === this._artUrl)
            return;
        this._artUrl = url;
        this._artCancellable?.cancel();
        this._artCancellable = null;
        if (!/^https?:\/\//.test(url)) {
            this._showCover(null);
            return;
        }

        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'music-widget']);
        const path = GLib.build_filenamev([dir,
            GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, url, -1)]);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            this._showCover(path);
            return;
        }

        const message = Soup.Message.new('GET', url);
        if (!message) {
            this._showCover(null);
            return;
        }
        const cancellable = new Gio.Cancellable();
        this._artCancellable = cancellable;
        this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                if (cancellable.is_cancelled())
                    return;
                if (message.get_status() !== Soup.Status.OK || !bytes.get_size())
                    throw new Error(`HTTP ${message.get_status()}`);
                GLib.mkdir_with_parents(dir, 0o700);
                Gio.File.new_for_path(path).replace_contents_bytes_async(
                    bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable,
                    (file, result) => {
                        try {
                            file.replace_contents_finish(result);
                            if (!cancellable.is_cancelled())
                                this._showCover(path);
                        } catch (e) {
                            if (!cancellable.is_cancelled()) {
                                this._showCover(null);
                                console.warn(`music-widget: cover: ${e.message}`);
                            }
                        }
                    });
            } catch (e) {
                if (!cancellable.is_cancelled()) {
                    this._showCover(null);
                    console.warn(`music-widget: cover: ${e.message}`);
                }
            }
        });
    }

    _showCover(path) {
        if (path === this._shownPath)
            return;
        this._shownPath = path;
        this._fadeSwap(this._cover, () => {
            this._cover.style = path ? `background-image: url("file://${path}");` : null;
            this._placeholder.visible = !path;
        });
    }
}

import { LibMedia } from "./libmedia.js";
import { LibMidi, createUnlockingAudioContext } from "./libmidi.js";
import { codeMap, KeyRepeatManager } from "./key.js";
import { EventQueue } from "./eventqueue.js";
import { initKbdListeners, setKbdHandler } from "./screenKbd.js";

// we need to import natives here, don't use System.loadLibrary
// since CheerpJ fails to load them in firefox and we can't set breakpoints
import canvasFontNatives from "./libcanvasfont.js";
import canvasGraphicsNatives from "./libcanvasgraphics.js";
import gles2Natives from "./libgles2.js";
import jsReferenceNatives from "./libjsreference.js";
import mediaBridgeNatives from "./libmediabridge.js";
import midiBridgeNatives from "./libmidibridge.js";

const evtQueue = new EventQueue();
const sp = new URLSearchParams(location.search);

const cheerpjWebRoot = '/app'+location.pathname.replace(/\/[^/]*$/,'');

const APP_ID = 'bouncetales';   // must match bouncetales.zip

let display = null;
let screenCtx = null;

// always scale smoothly to fill the screen (Maximize key is not used in this layout)
let fractionScale = true;
let scaleSet = false;

const keyRepeatManager = new KeyRepeatManager();

window.evtQueue = evtQueue;

function autoscale() {
    if (!scaleSet) return;
    const area = document.getElementById('screen-area');
    const cs = getComputedStyle(area);
    const w = area.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const h = area.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const cw = screenCtx.canvas.width, ch = screenCtx.canvas.height;
    let scale = Math.min(w / cw, h / ch);
    if (!fractionScale) scale = Math.max(1, Math.floor(scale));
    display.style.width = Math.floor(cw * scale) + 'px';
    display.style.height = Math.floor(ch * scale) + 'px';
}

function pointerCoordinates(e) {
    const p = e.changedTouches ? e.changedTouches[0] : e;
    const r = display.getBoundingClientRect();
    return {
        x: Math.floor((p.clientX - r.left) * display.width / r.width),
        y: Math.floor((p.clientY - r.top) * display.height / r.height)
    };
}

function setListeners() {
    let mouseDown = false;
    let noMouse = false;

    setKbdHandler((isDown, key) => {
        const symbol = key.startsWith('Digit') ? key.substring(5) : '\x00';
        keyRepeatManager.post(isDown, key, {symbol, ctrlKey: false, shiftKey: false});
    });

    function handleKeyEvent(e) {
        const isDown = e.type === 'keydown';

        if (codeMap[e.code]) {
            keyRepeatManager.post(isDown, e.code, {
                symbol: e.key.length == 1 ? e.key.charCodeAt(0) : '\x00',
                ctrlKey: e.ctrlKey,
                shiftKey: e.shiftKey
            })
        }
        e.preventDefault();
    }

    display.addEventListener('keydown', handleKeyEvent);
    display.addEventListener('keyup', handleKeyEvent);

    keyRepeatManager.register((kind, key, args) => {
        if (kind === 'click') {
            // nothing to do on click: key down/up already went to the game
        } else if (codeMap[key]) {
            evtQueue.queueEvent({
                kind: kind === 'up' ? 'keyup' : 'keydown',
                args: [codeMap[key], args.symbol, args.ctrlKey, args.shiftKey]
            });
        }
    });

    display.addEventListener('mousedown', async e => {
        display.focus();
        if (noMouse) return;

        evtQueue.queueEvent({
            kind: 'pointerpressed',
            ...pointerCoordinates(e),
        });

        mouseDown = true;

        e.preventDefault();
    });

    display.addEventListener('mousemove', async e => {
        if (noMouse) return;
        if (!mouseDown) return;

        evtQueue.queueEvent({
            kind: 'pointerdragged',
            ...pointerCoordinates(e),
        });

        e.preventDefault();
    });

    document.addEventListener('mouseup', async e => {
        if (noMouse) return;
        if (!mouseDown) return;

        mouseDown = false;

        evtQueue.queueEvent({
            kind: 'pointerreleased',
            ...pointerCoordinates(e),
        });

        e.preventDefault();
    });


    display.addEventListener('touchstart', async e => {
        display.focus();
        noMouse = true;

        evtQueue.queueEvent({
            kind: 'pointerpressed',
            ...pointerCoordinates(e),
        });

        e.preventDefault();
    }, {passive: false});

    display.addEventListener('touchmove', async e => {
        noMouse = true;

        evtQueue.queueEvent({
            kind: 'pointerdragged',
            ...pointerCoordinates(e),
        });

        e.preventDefault();
    }, {passive: false});

    display.addEventListener('touchend', async e => {
        noMouse = true;

        evtQueue.queueEvent({
            kind: 'pointerreleased',
            ...pointerCoordinates(e),
        });

        e.preventDefault();
    });

    document.addEventListener('mousedown', e => {
        setTimeout(() => display.focus(), 20);
        ;
    });

    display.addEventListener('blur', e => {
        // it doesn't work without any timeout
        setTimeout(() => display.focus(), 10);
        ;
    });

    window.addEventListener('resize', autoscale);
    window.addEventListener('orientationchange', () => setTimeout(autoscale, 150));

    initKbdListeners();
}

function setFaviconFromBuffer(arrayBuffer) {
    const blob = new Blob([arrayBuffer], { type: 'image/png' });

    const reader = new FileReader();
    reader.onload = function() {
        const dataURL = reader.result;

        let link = document.querySelector("link[rel*='icon']");
        if (!link) {
            link = document.createElement('link');
            link.setAttribute('rel', 'icon');
            document.head.appendChild(link);
        }
        link.setAttribute('href', dataURL);
    };
    reader.readAsDataURL(blob);
}

function setStatus(msg, isError) {
    const el = document.getElementById('loading');
    el.hidden = false;
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
}

// CheerpJ downloads freej2me-web.jar and bouncetales.zip with HTTP Range requests.
// Check the host supports them so we can show a clear message instead of "FORBIDDEN: Reading file failed".
async function checkRangeSupport() {
    try {
        const r = await fetch('freej2me-web.jar', { headers: { Range: 'bytes=0-15' }, cache: 'no-store' });
        if (r.status === 206) return true;
        console.warn('Range check: status', r.status);
        return false;
    } catch (e) {
        console.warn('Range check failed', e);
        return false;
    }
}

async function ensureAppInstalled(lib, appId) {
    let installed = false;
    try {
        installed = !!(await cjFileBlob('/files/' + appId + '/app.jar'));
    } catch (e) { installed = false; }

    if (!installed || sp.get('reset')) {
        const launcherUtil = await lib.pl.zb3.freej2me.launcher.LauncherUtil;
        await launcherUtil.installFromBundle(cheerpjWebRoot + '/', appId);
    }
}

async function init() {
    setStatus("Loading emulator...");

    if (typeof cheerpjInit !== 'function') {
        setStatus("Could not load the CheerpJ engine (loader.js from cjrtnc.leaningtech.com). Check your internet connection and reload.", true);
        return;
    }
    if (!(await checkRangeSupport())) {
        setStatus("This web server does not support HTTP Range requests (needed by the emulator). Host the files on GitHub Pages / a server that supports Range.", true);
        return;
    }

    display = document.getElementById('display');
    screenCtx = display.getContext('2d');

    setListeners();

    window.libmidi = new LibMidi(createUnlockingAudioContext());
    await window.libmidi.init();
    window.libmidi.midiPlayer.addEventListener('end-of-media', e => {
        window.evtQueue.queueEvent({kind: 'player-eom', player: e.target});
    })
    window.libmedia = new LibMedia();

    await cheerpjInit({
        enableDebug: false,
        natives: {
            ...canvasFontNatives,
            ...canvasGraphicsNatives,
            ...gles2Natives,
            ...jsReferenceNatives,
            ...mediaBridgeNatives,
            ...midiBridgeNatives,
            async Java_pl_zb3_freej2me_bridge_shell_Shell_setTitle(lib, title) {
                document.title = title;
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_setIcon(lib, iconBytes) {
                if (iconBytes) {
                    setFaviconFromBuffer(iconBytes.buffer);
                }
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_getScreenCtx(lib) {
                return screenCtx;
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_setCanvasSize(lib, width, height) {
                if (!scaleSet) {
                    document.getElementById('loading').hidden = true;
                    display.style.display = '';
                    document.body.classList.add('playing');
                    scaleSet = true;
                    display.focus();
                }
                screenCtx.canvas.width = width;
                screenCtx.canvas.height = height;
                autoscale();
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_waitForAndDispatchEvents(lib, listener) {
                const KeyEvent = await lib.pl.zb3.freej2me.bridge.shell.KeyEvent;
                const PointerEvent = await lib.pl.zb3.freej2me.bridge.shell.PointerEvent;

                const evt = await evtQueue.waitForEvent();
                if (evt.kind == 'keydown') {
                    await listener.keyPressed(await new KeyEvent(...evt.args));
                } else if (evt.kind == 'keyup') {
                    await listener.keyReleased(await new KeyEvent(...evt.args));
                } else if (evt.kind == 'pointerpressed') {
                    await listener.pointerPressed(await new PointerEvent(evt.x, evt.y));
                } else if (evt.kind == 'pointerdragged') {
                    await listener.pointerDragged(await new PointerEvent(evt.x, evt.y));
                } else if (evt.kind == 'pointerreleased') {
                    await listener.pointerReleased(await new PointerEvent(evt.x, evt.y));
                } else if (evt.kind == 'player-eom') {
                    await listener.playerEOM(evt.player);
                } else if (evt.kind == 'player-video-frame') {
                    await listener.playerVideoFrame(evt.player);
                }
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_restart(lib) {
                location.reload();
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_exit(lib) {
                location.reload();
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_sthop(lib) {
                debugger;
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_say(lib, sth) {
                console.log('[say]', sth);
            },
            async Java_pl_zb3_freej2me_bridge_shell_Shell_sayObject(lib, label, obj) {
                debugger;
                console.log('[sayobject]', label, obj);
            }
        }
    });

    setStatus("Starting game...");

    const lib = await cheerpjRunLibrary(cheerpjWebRoot+"/freej2me-web.jar");

    const FreeJ2ME = await lib.org.recompile.freej2me.FreeJ2ME;

    await ensureAppInstalled(lib, APP_ID);
    const args = ['app', APP_ID];

    FreeJ2ME.main(args).catch(e => {
        e.printStackTrace();
        setStatus('The game crashed. Reload to try again.', true);
    });


}

init();

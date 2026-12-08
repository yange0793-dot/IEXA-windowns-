"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.MacDesktopAdapter = void 0;
const node_child_process_1 = require("node:child_process");
const node_readline_1 = require("node:readline");
const node_crypto_1 = require("node:crypto");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const DesktopHelperPath_1 = require("./DesktopHelperPath");
const DesktopHelperLifetime_1 = require("./DesktopHelperLifetime");
const DesktopLiveState_1 = require("./DesktopLiveState");
/** The native bridge shares the managed observation/ownership protocol. */
class MacDesktopAdapter {
    captureFrames;
    child;
    pending = new Map();
    nonce = '';
    constructor(captureFrames) {
        this.captureFrames = captureFrames;
    }
    close() {
        const child = this.child;
        this.child = undefined;
        child?.stdin.end();
        child?.kill();
        for (const request of this.pending.values())
            request.reject(new Error('macOS desktop bridge stopped; observe before further input.'));
        this.pending.clear();
    }
    start() {
        (0, DesktopHelperLifetime_1.assertDesktopHelpersOpen)();
        if (this.child)
            return this.child;
        const executable = path.join((0, DesktopHelperPath_1.desktopApplicationRoot)().replace(/\.asar$/i, '.asar.unpacked'), 'desktop-agent/macos/publish/IexaDesktopAgent');
        if (!fs.existsSync(executable))
            throw new Error('macOS desktop bridge missing. Run npm run desktop:mac.');
        const child = (0, node_child_process_1.spawn)(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
        (0, DesktopHelperLifetime_1.trackDesktopHelper)(child);
        this.child = child;
        this.nonce = (0, node_crypto_1.randomUUID)();
        let diagnostic = '';
        child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2000); });
        (0, node_readline_1.createInterface)({ input: child.stdout }).on('line', line => {
            try {
                const reply = JSON.parse(line);
                const request = this.pending.get(reply.id);
                if (request) {
                    this.pending.delete(reply.id);
                    request.resolve(reply);
                }
            }
            catch {
                this.close();
            }
        });
        child.once('error', () => this.close());
        child.once('exit', () => {
            if (this.child === child) {
                for (const request of this.pending.values())
                    request.reject(new Error(`macOS desktop bridge exited. ${diagnostic}`));
                this.pending.clear();
                this.child = undefined;
            }
        });
        return child;
    }
    async execute(args, signal) {
        const started = Date.now();
        let timer;
        const abort = () => this.close();
        try {
            signal?.throwIfAborted();
            const child = this.start(), id = (0, node_crypto_1.randomUUID)();
            const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
            signal?.addEventListener('abort', abort, { once: true });
            timer = setTimeout(abort, Math.max(15000, Math.min(90000, Number(args.timeoutMs || args.waitForWindowMs || 15000) + 5000)));
            child.stdin.write(JSON.stringify({ ...args, id }) + '\n');
            const response = await reply;
            const bytes = typeof response.imageBase64 === 'string' ? Buffer.from(response.imageBase64, 'base64') : undefined;
            delete response.imageBase64;
            delete response.id;
            const result = {
                success: response.ok === true && response.data?.found !== false,
                output: JSON.stringify(response), durationMs: Date.now() - started,
                metadata: { action: args.action, nativeInstanceNonce: this.nonce, backgroundAdapter: 'macos-accessibility', backgroundCapabilities: ['AXPress', 'AXValue'] },
            };
            if (bytes?.length) {
                const preview = { ...result, imageData: bytes, imageMimeType: 'image/png' };
                (0, DesktopLiveState_1.recordDesktopTransportPreview)(preview, { backend: 'native' });
                if (args.action === 'frame' || args.captureFrame === true || args.captureFrame !== false && this.captureFrames) {
                    result.imageData = bytes;
                    result.imageMimeType = 'image/png';
                }
            }
            return result;
        }
        catch (error) {
            return { success: false, output: error.message, cancelled: signal?.aborted || undefined, durationMs: Date.now() - started };
        }
        finally {
            if (timer)
                clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    }
}
exports.MacDesktopAdapter = MacDesktopAdapter;
//# sourceMappingURL=MacDesktopAdapter.js.map
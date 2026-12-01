// =====================================================================================
//  TURZX 2.8" Round LCD  -  SignalRGB LCD plugin  v1.3 (unofficial, community)
//  USB: VID 0x1CBE / PID 0x0028  (raw USB, not the serial Turzx models)
//
//  Registers the screen as a SignalRGB LCD (DeviceType "lcd" + @SignalRGB/lcd), so faces
//  are chosen in SignalRGB's LCD tab. Each rendered frame is fetched as a JPEG and sent with
//  the screen's image command (0x65). Every write is followed by reading the screen's reply;
//  the screen stops accepting data ~10 s in if replies go unread.
//
//  Protocol notes (all confirmed on hardware during test builds v8-v15):
//    - Packets: 512 bytes, DES-CBC key/IV "slv3tuzx", timestamp = ms since local midnight.
//    - Replies arrive on EP 0x81; reads need a 512-byte buffer (an empty array never reads).
//      Each reply is 512 bytes, echoes the command byte, and is followed by an empty packet.
//    - No keep-alive is needed; re-sending the init sequence mid-stream breaks the session.
//    - Tested stable at 20 fps (~10 ms write + ~4 ms reply per ~48 KB frame).
//
//  v1.1 (lower CPU): table-based DES (same bytes, ~30x faster than v1.0's bit-array DES);
//  when the face hasn't changed for 1 s, frames are requested only 4x/s until it changes;
//  unchanged frames are re-sent every 30 s instead of every 2 s; timings in the stats line.
//  v1.3: Max FPS now goes up to 60 (untested on hardware; the stats line shows the real rate).
//  v1.2: change check compares size, then bytes, against the last sent frame (stops at the first
//  difference) instead of hashing every frame; falls back to hashing if SignalRGB reuses one buffer.
//
//  Only one plugin may claim this VID/PID: remove the test files (..._safe.js, ..._face.js)
//  from the Plugins folder. Close the vendor TURZX software before using this.
// =====================================================================================

import LCD from "@SignalRGB/lcd";

export function Name() { return "TURZX 2.8\" Round LCD"; }
export function Publisher() { return "Community (unofficial)"; }
export function VendorId() { return 0x1CBE; }
export function ProductId() { return 0x0028; }
export function Type() { return "rawusb"; }
export function DeviceType() { return "lcd"; }
export function Size() { return [1, 1]; }
export function LedNames() { return []; }
export function LedPositions() { return []; }
export function DefaultPosition() { return [0, 0]; }
export function DefaultScale() { return 1.0; }
export function Validate(endpoint) { return endpoint.interface === 0; }

export function ControllableParameters() {
	return [
		{ "property": "LcdFps", "label": "Max frames per second", "type": "combobox",
		  "values": ["5", "10", "15", "20", "30", "45", "60"], "default": "20" },
		{ "property": "LcdJpegQuality", "label": "JPEG quality", "type": "number",
		  "min": "40", "max": "95", "default": "80" }
	];
}

var LCD_W = 480, LCD_H = 480;
var EP_OUT = 0x01, EP_IN = 0x81;
var DES_KEY = [0x73, 0x6C, 0x76, 0x33, 0x74, 0x75, 0x7A, 0x78];   // "slv3tuzx" (key AND iv)
var REPLY_TIMEOUT_MS = 1000;
var RETRY_DELAY_MS = 10000, MAX_RETRIES = 3;
var IDLE_AFTER_MS = 1000, IDLE_POLL_MS = 250;   // static face: poll 4x/s until something changes
var RESEND_MS = 30000;                          // re-send an unchanged frame this often (safety only)

var aborted = false, readLogCount = 3;    // 3 = don't log individual reads
var lcdReady = false, streaming = false;
var failedAt = 0, retries = 0, streamStartedAt = 0;

var lastCheckAt = 0, lastSendAt = 0, lastHash = -1, lastNoFrameLog = 0, lastStatsLog = 0;
var framesSent = 0, framesSkipped = 0, bytesSent = 0, missedReplies = 0, notOkReplies = 0, emptyFrames = 0;
var lastJpg = null, hashMode = false;
var lastChangeAt = 0, polls = 0, tFetch = 0, tHash = 0, tBuild = 0, tWrite = 0, tReply = 0;
var firstFrameLogged = false, getFrameErrorLogged = false, qualityArgRejected = false;

export function Initialize() {
	aborted = false; streaming = false; retries = 0; failedAt = 0;
	device.log("TURZX v1.3 starting");
	setupLcd();
	startStream();
}

export function Render() {
	var now = Date.now();
	if (streaming) {
		streamTick(now);
		if (retries > 0 && now - streamStartedAt > 60000) { retries = 0; }   // healthy again
		return;
	}
	// After a failed write: retry a fresh start a few times before giving up.
	if (failedAt && retries < MAX_RETRIES && now - failedAt > RETRY_DELAY_MS) {
		retries++;
		device.log("TURZX retry " + retries + "/" + MAX_RETRIES + " after a failed write");
		startStream();
		if (!streaming && retries >= MAX_RETRIES) {
			device.log("TURZX giving up. Unplug and replug the screen's USB, then reload the plugin.");
		}
	}
}

export function Shutdown() {
	streaming = false;
	device.log("TURZX stopped (screen keeps the last frame). " + statsText());
}

export function onLcdFpsChanged() { device.log("TURZX max FPS now " + fpsLimit()); }
export function onLcdJpegQualityChanged() { qualityArgRejected = false; device.log("TURZX JPEG quality now " + jpegQuality()); }

// ------------------------------------------------------------------------------------
function setupLcd() {
	try {
		LCD.initialize({ width: LCD_W, height: LCD_H, circular: true });
		lcdReady = true;
	} catch (e) {
		lcdReady = false;
		device.log("TURZX LCD.initialize failed: " + errText(e) + " (this SignalRGB version may not support plugin LCDs)");
	}
}

function startStream() {
	if (!lcdReady) { setupLcd(); }
	if (!lcdReady) { return; }
	aborted = false;
	wake();
	if (aborted) { failedAt = Date.now(); device.log("TURZX could not initialise the screen (write failed)."); return; }
	lastHash = -1; lastJpg = null; lastSendAt = 0; lastCheckAt = 0; lastStatsLog = Date.now(); firstFrameLogged = false;
	lastChangeAt = Date.now(); resetTimings();
	streamStartedAt = Date.now(); failedAt = 0;
	streaming = true;
	device.log("TURZX streaming at up to " + fpsLimit() + " fps. Choose a face in SignalRGB's LCD tab.");
}

// Vendor init sequence from the USB capture, with its pauses (ms after each command).
function wake() {
	step("0x0A sync", 0x0A, [], 15);
	step("0x6F", 0x6F, [], 10);
	step("0x70", 0x70, [], 20);
	step("0x0D", 0x0D, [0x01], 110);
	step("0x0E brightness 100", 0x0E, [100], 300);
	step("0x34", 0x34, [], 15);
	if (!aborted) {
		noteReply("overlay clear", sendImage(0x66, base64ToBytes(OVERLAY_PNG_B64)));   // transparent PNG on the overlay layer
		device.pause(30);
	}
}

function streamTick(now) {
	var interval = 1000 / fpsLimit();
	if (now - lastChangeAt > IDLE_AFTER_MS) { interval = Math.max(interval, IDLE_POLL_MS); }   // face is static
	if (now - lastCheckAt < interval) { return; }
	lastCheckAt = now;
	polls++;

	var t0 = Date.now();
	var jpg = fetchFrame();
	var t1 = Date.now(); tFetch += t1 - t0;
	if (jpg.length === 0) {
		emptyFrames++;
		if (now - lastNoFrameLog > 30000) { lastNoFrameLog = now; device.log("TURZX no frame from SignalRGB - choose a face in the LCD tab."); }
		return;
	}
	if (!firstFrameLogged) { firstFrameLogged = true; device.log("TURZX first frame: " + inspectJpeg(jpg)); }

	var changed = frameChanged(jpg);
	var t2 = Date.now(); tHash += t2 - t1;
	if (!changed) {
		if (now - lastSendAt < RESEND_MS) { framesSkipped++; logStatsIfDue(now); return; }   // unchanged
	} else { lastChangeAt = now; }

	var data = buildCommand(0x65, be32(jpg.length), tickNow()).concat(jpg);
	var t3 = Date.now(); tBuild += t3 - t2;
	var w = device.bulk_transfer(EP_OUT, data, data.length, 1500);
	var t4 = Date.now(); tWrite += t4 - t3;
	if (!writeOk(w, data.length)) {
		streaming = false; failedAt = now;
		device.log("TURZX frame write failed after " + framesSent + " frames: " + describe(w));
		return;
	}
	var r = readReplyFor(0x65, REPLY_TIMEOUT_MS);
	tReply += Date.now() - t4;
	if (!r.length) { missedReplies++; } else if (r[1] !== 0xC8) { notOkReplies++; }
	framesSent++; bytesSent += jpg.length;
	lastJpg = jpg; lastSendAt = now;
	logStatsIfDue(now);
}

// Changed vs the last SENT frame? Different size = changed (almost every animated frame);
// same size = compare bytes, which stops at the first difference. If SignalRGB ever hands back
// the same array object it filled in place, a byte compare would always say "unchanged", so
// switch permanently to hashing (the v1.1 method) for this session.
function frameChanged(jpg) {
	if (!hashMode && lastJpg !== null && jpg === lastJpg) {
		hashMode = true; lastHash = -1;
		device.log("TURZX getFrame reuses its buffer - using hash comparison instead");
	}
	if (hashMode) { var h = quickHash(jpg), c = h !== lastHash; lastHash = h; return c; }
	if (lastJpg === null || jpg.length !== lastJpg.length) { return true; }
	for (var i = jpg.length - 1; i >= 0; i--) { if (jpg[i] !== lastJpg[i]) { return true; } }
	return false;
}

function logStatsIfDue(now) {
	if (now - lastStatsLog < 60000) { return; }
	var secs = (now - lastStatsLog) / 1000;
	lastStatsLog = now;
	device.log("TURZX " + statsText() + " | last " + Math.round(secs) + " s: " + polls + " frame requests, " + sentInPeriod() + " sent | " + timingText());
	resetTimings();
}

var sentAtPeriodStart = 0;
function sentInPeriod() { return framesSent - sentAtPeriodStart; }
function resetTimings() { polls = 0; tFetch = 0; tHash = 0; tBuild = 0; tWrite = 0; tReply = 0; sentAtPeriodStart = framesSent; }
function timingText() {
	var n = polls || 1, m = sentInPeriod() || 1;
	return "avg ms: getFrame " + (tFetch / n).toFixed(1) + ", compare " + (tHash / n).toFixed(1) +
		", build " + (tBuild / m).toFixed(1) + ", write " + (tWrite / m).toFixed(1) + ", reply " + (tReply / m).toFixed(1);
}

function fetchFrame() {
	var raw = null;
	try {
		raw = qualityArgRejected ? LCD.getFrame({ format: "JPEG" }) : LCD.getFrame({ format: "JPEG", quality: jpegQuality() });
	} catch (e) {
		if (!qualityArgRejected) {
			qualityArgRejected = true;
			try { raw = LCD.getFrame({ format: "JPEG" }); } catch (e2) { logGetFrameError(e2); }
		} else { logGetFrameError(e); }
	}
	var a = toArray(raw);
	if (a.length < 4 || a[0] !== 0xFF || a[1] !== 0xD8) {
		if (a.length > 0 && !getFrameErrorLogged) { getFrameErrorLogged = true; device.log("TURZX getFrame returned non-JPEG data: " + describe(raw)); }
		return [];
	}
	return a;
}

function logGetFrameError(e) {
	if (!getFrameErrorLogged) { getFrameErrorLogged = true; device.log("TURZX LCD.getFrame failed: " + errText(e)); }
}

// ------------------------------------------------------------------------------------
function epIn() { return EP_IN; }
function fpsLimit() { var n = parseInt(String(LcdFps), 10); return (isNaN(n) || n < 1) ? 20 : Math.min(n, 60); }
function jpegQuality() { var n = parseInt(String(LcdJpegQuality), 10); return isNaN(n) ? 80 : Math.max(40, Math.min(95, n)); }
function errText(e) { return e && e.message ? e.message : String(e); }
function zeros(n) { var a = new Array(n); for (var i = 0; i < n; i++) { a[i] = 0; } return a; }

function statsText() {
	var avgKb = framesSent ? (bytesSent / framesSent / 1024).toFixed(1) : "0";
	return framesSent + " frames sent, " + missedReplies + " replies missing, " + notOkReplies + " not OK, " + staleReplies + " stale skipped, " + framesSkipped + " unchanged skipped, avg " + avgKb + " KB";
}

// FNV-1a over every byte, so even a one-digit change is caught.
function quickHash(a) {
	var h = 0x811C9DC5 ^ a.length;
	for (var i = 0; i < a.length; i++) { h = Math.imul(h ^ a[i], 0x01000193); }
	return h | 0;
}

function inspectJpeg(a) {
	var i = 2;
	while (i + 9 < a.length) {
		if (a[i] !== 0xFF) { break; }
		var mk = a[i + 1], len = (a[i + 2] << 8) | a[i + 3];
		if (mk >= 0xC0 && mk <= 0xC2) {
			var hgt = (a[i + 5] << 8) | a[i + 6], wid = (a[i + 7] << 8) | a[i + 8];
			return a.length + " bytes, " + wid + "x" + hgt + (mk === 0xC2 ? ", PROGRESSIVE (may not display)" : ", baseline") +
				((wid !== LCD_W || hgt !== LCD_H) ? " - WARNING: not " + LCD_W + "x" + LCD_H : "");
		}
		if (mk === 0xDA) { break; }
		i += 2 + len;
	}
	return a.length + " bytes";
}

// ------------------------------------------------------------------------------------
//  Transport, packet building, DES and the overlay asset
// ------------------------------------------------------------------------------------
function step(label, cmd, args, pauseMs) {
	if (aborted) { return; }
	device.log("TURZX -> " + label);
	noteReply(label, sendCommand(cmd, args));
	if (!aborted && pauseMs) { device.pause(pauseMs); }
}

// Missing replies are expected on this setup and are NOT fatal; a failed WRITE is.
function noteReply(label, r) {
	if (r && r.length >= 2) {
		device.log("TURZX <- " + label + " reply status byte = " + r[1] + (r[1] === 0xC8 ? " (OK)" : " (unexpected)"));
	}
}

// ------------------------------------------------------------------------------------
//  Packet building
// ------------------------------------------------------------------------------------
// Plaintext (500 bytes):  [cmd][00 1A 6D][tick u32 LE][args...][zero padding]
// Wire (512 bytes):       DES-CBC(PKCS7(plaintext)) = 504 bytes, then 00 00 00 00 00 00 A1 1A
function buildCommand(cmd, args, tick) {
	var plain = new Array(500);
	for (var i = 0; i < 500; i++) { plain[i] = 0; }
	plain[0] = cmd; plain[1] = 0x00; plain[2] = 0x1A; plain[3] = 0x6D;
	plain[4] = tick & 0xFF; plain[5] = (tick >>> 8) & 0xFF; plain[6] = (tick >>> 16) & 0xFF; plain[7] = (tick >>> 24) & 0xFF;
	for (var j = 0; j < args.length; j++) { plain[8 + j] = args[j] & 0xFF; }
	for (var p = 0; p < 4; p++) { plain.push(0x04); }              // PKCS7 pad: 500 -> 504
	var out = desCbcEncrypt(plain, DES_KEY, DES_KEY);
	return out.concat([0, 0, 0, 0, 0, 0, 0xA1, 0x1A]);
}

// Milliseconds since local midnight, as turing-smart-screen-python sends (proven on this screen in v14/v15).
function tickNow() {
	var d = new Date(), m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
	return ((d.getTime() - m.getTime()) >>> 0);
}

function be32(n) { return [(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]; }

// SignalRGB's bulk_transfer returns an OBJECT: { length: <bytes transferred, or -1 on failure>, data: [...] }
function toArray(r) {
	if (r === null || r === undefined) { return []; }
	if (Array.isArray(r)) { return r; }
	if (typeof r === "object") {
		if (typeof r.length === "number" && r.length < 0) { return []; }              // failed / timed out
		if (r.data !== undefined && r.data !== null) {
			var d = toArray(r.data);
			return (typeof r.length === "number" && r.length >= 0 && r.length < d.length) ? d.slice(0, r.length) : d;
		}
		if (typeof r.length === "number") { return Array.prototype.slice.call(r); }
		if (typeof r.byteLength === "number") { return Array.prototype.slice.call(new Uint8Array(r)); }
	}
	return [];
}
function writeOk(w, expected) {
	return !!w && typeof w === "object" && w.length === expected;
}
function hexHead(a, n) {
	var s = "";
	for (var i = 0; i < n && i < a.length; i++) { s += (a[i] < 16 ? "0" : "") + (a[i] & 0xFF).toString(16); }
	return s;
}
// Safe description of whatever SignalRGB returned (never throws).
function describe(x) {
	try {
		var out = "typeof=" + typeof x + ", tag=" + Object.prototype.toString.call(x) + ", isArray=" + Array.isArray(x);
		if (x !== null && typeof x === "object") {
			out += ", keys=[" + Object.keys(x).slice(0, 8).join(",") + "]";
			if (typeof x.length === "number") { out += ", length=" + x.length + ", head=" + hexHead(toArray(x), 16); }
			if (x.length < 0 || x.data === undefined) { out += ", json=" + String(JSON.stringify(x)).slice(0, 200); }
		} else { out += ", value=" + String(x); }
		return out;
	} catch (e) { return "describe failed: " + e; }
}

// The capture shows the screen answers in ~0.3 ms, so a missing reply is NOT a timing problem.
// v15: each reply is 512 bytes followed by an empty (zero-length) USB packet. Reading once per
// command left those empty packets queued, so replies drifted one slot behind (seen in the v14 log).
// Now: read until the reply whose first byte echoes the command we sent, skipping empty packets
// and stale replies, then consume the trailing empty packet. A 512-byte buffer is required (v14).
var staleReplies = 0, staleLogged = 0;
function readReplyFor(cmd, firstTimeoutMs) {
	for (var i = 0; i < 8; i++) {
		var raw = device.bulk_transfer(epIn(), zeros(512), 512, i === 0 ? firstTimeoutMs : 50);
		var len = (raw && typeof raw.length === "number") ? raw.length : -1;
		if (len === 0) { continue; }                     // empty end-of-reply packet
		if (len < 0) { return []; }                      // nothing more is coming
		var arr = toArray(raw);
		if (cmd === undefined || arr[0] === cmd) {
			device.bulk_transfer(epIn(), zeros(512), 512, 20);   // its trailing empty packet
			return arr;
		}
		staleReplies++;
		if (staleLogged < 5) { staleLogged++; device.log("TURZX skipped stale reply to 0x" + arr[0].toString(16) + " while waiting for 0x" + cmd.toString(16)); }
	}
	return [];
}

function readReply(cmd) {
	var arr = readReplyFor(cmd, 200);
	if (readLogCount < 3) { readLogCount++; device.log("TURZX IN read" + (cmd !== undefined ? " for 0x" + cmd.toString(16) : "") + ": " + (arr.length ? arr.length + " bytes, head " + hexHead(arr, 16) : "no reply")); }
	return arr;
}

function sendCommand(cmd, args) {
	var pkt = buildCommand(cmd, args, tickNow());
	var w = device.bulk_transfer(EP_OUT, pkt, 512, 1000);
	if (!writeOk(w, 512)) { aborted = true; device.log("TURZX write failed: " + describe(w) + " - stopping."); return []; }
	return readReply(cmd);
}

// Image upload = one bulk transfer: [512B encrypted header, length big-endian at plaintext 8..11][raw image bytes]
function sendImage(cmd, bytes) {
	var data = buildCommand(cmd, be32(bytes.length), tickNow()).concat(Array.prototype.slice.call(bytes));
	var w = device.bulk_transfer(EP_OUT, data, data.length, 3000);
	if (!writeOk(w, data.length)) { aborted = true; device.log("TURZX image write failed: " + describe(w) + " - stopping."); return []; }
	return readReply(cmd);
}

// ------------------------------------------------------------------------------------
//  Pure-JS DES (SignalRGB provides no crypto library). Verified against the capture.
// ------------------------------------------------------------------------------------
var IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
var FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
var EXP = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
var PBOX = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
var PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
var PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
var SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
var SBOX = [
[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]
];

function bytesToBits(b, off) {
	var bits = new Array(64);
	for (var i = 0; i < 64; i++) { bits[i] = (b[off + (i >> 3)] >> (7 - (i & 7))) & 1; }
	return bits;
}
function permute(bits, table) {
	var out = new Array(table.length);
	for (var i = 0; i < table.length; i++) { out[i] = bits[table[i] - 1]; }
	return out;
}
function desSubkeys(key) {
	var cd = permute(bytesToBits(key, 0), PC1);
	var C = cd.slice(0, 28), D = cd.slice(28), keys = [];
	for (var r = 0; r < 16; r++) {
		for (var s = 0; s < SHIFTS[r]; s++) { C.push(C.shift()); D.push(D.shift()); }
		keys.push(permute(C.concat(D), PC2));
	}
	return keys;
}
// Fast DES: 32-bit integer rounds with lookup tables built once at load from the reference
// tables above (IP/FP/EXP/PBOX/SBOX/subkeys). v1.0 permuted arrays of single bits and allocated
// thousands of temporary arrays per frame; output is bit-for-bit identical (verified vs OpenSSL).
function makePermTables(table) {            // T[j*256+v] = [hi, lo] contribution of input byte j = v
	var T = new Array(8 * 256);
	for (var j = 0; j < 8; j++) {
		for (var v = 0; v < 256; v++) {
			var hi = 0, lo = 0;
			for (var o = 0; o < 64; o++) {
				var src = table[o] - 1;                       // 0-based input bit
				if ((src >> 3) === j && ((v >> (7 - (src & 7))) & 1)) {
					if (o < 32) { hi |= 1 << (31 - o); } else { lo |= 1 << (63 - o); }
				}
			}
			T[j * 256 + v] = [hi | 0, lo | 0];
		}
	}
	return T;
}
var IP_T = makePermTables(IP), FP_T = makePermTables(FP);

var SP_T = (function () {                    // SP_T[s*64+x]: S-box s on 6-bit x, then the P permutation
	var T = new Array(512);
	for (var s = 0; s < 8; s++) {
		for (var x = 0; x < 64; x++) {
			var v = SBOX[s][(((x >> 4) & 2) | (x & 1)) * 16 + ((x >> 1) & 15)];
			var pre = new Array(32);
			for (var i = 0; i < 32; i++) { pre[i] = 0; }
			for (var b = 0; b < 4; b++) { pre[s * 4 + b] = (v >> (3 - b)) & 1; }
			var out = 0;
			for (var k = 0; k < 32; k++) { if (pre[PBOX[k] - 1]) { out |= 1 << (31 - k); } }
			T[s * 64 + x] = out | 0;
		}
	}
	return T;
})();

var KEY_CHUNKS = (function () {              // 16 rounds x 8 six-bit subkey chunks
	var keys = desSubkeys(DES_KEY), out = new Array(128);
	for (var r = 0; r < 16; r++) {
		for (var s = 0; s < 8; s++) {
			var c = 0;
			for (var b = 0; b < 6; b++) { c = (c << 1) | keys[r][s * 6 + b]; }
			out[r * 8 + s] = c;
		}
	}
	return out;
})();

function desCbcEncrypt(data, key, iv) {       // key is always DES_KEY (subkeys precomputed)
	var out = new Array(data.length);
	var p0 = iv[0], p1 = iv[1], p2 = iv[2], p3 = iv[3], p4 = iv[4], p5 = iv[5], p6 = iv[6], p7 = iv[7];
	for (var off = 0; off < data.length; off += 8) {
		var b0 = data[off] ^ p0, b1 = data[off + 1] ^ p1, b2 = data[off + 2] ^ p2, b3 = data[off + 3] ^ p3;
		var b4 = data[off + 4] ^ p4, b5 = data[off + 5] ^ p5, b6 = data[off + 6] ^ p6, b7 = data[off + 7] ^ p7;
		var t, L = 0, R = 0;
		t = IP_T[b0]; L |= t[0]; R |= t[1];          t = IP_T[256 + b1]; L |= t[0]; R |= t[1];
		t = IP_T[512 + b2]; L |= t[0]; R |= t[1];    t = IP_T[768 + b3]; L |= t[0]; R |= t[1];
		t = IP_T[1024 + b4]; L |= t[0]; R |= t[1];   t = IP_T[1280 + b5]; L |= t[0]; R |= t[1];
		t = IP_T[1536 + b6]; L |= t[0]; R |= t[1];   t = IP_T[1792 + b7]; L |= t[0]; R |= t[1];
		for (var r = 0; r < 16; r++) {
			var Rr = (R >>> 1) | (R << 31), k = r * 8;   // R rotated right: E-box groups become shifts
			var f = SP_T[((Rr >>> 26) & 63) ^ KEY_CHUNKS[k]]
				| SP_T[64 + (((Rr >>> 22) & 63) ^ KEY_CHUNKS[k + 1])]
				| SP_T[128 + (((Rr >>> 18) & 63) ^ KEY_CHUNKS[k + 2])]
				| SP_T[192 + (((Rr >>> 14) & 63) ^ KEY_CHUNKS[k + 3])]
				| SP_T[256 + (((Rr >>> 10) & 63) ^ KEY_CHUNKS[k + 4])]
				| SP_T[320 + (((Rr >>> 6) & 63) ^ KEY_CHUNKS[k + 5])]
				| SP_T[384 + (((Rr >>> 2) & 63) ^ KEY_CHUNKS[k + 6])]
				| SP_T[448 + ((((Rr & 15) << 2) | (Rr >>> 30)) ^ KEY_CHUNKS[k + 7])];
			var nr = L ^ f; L = R; R = nr;
		}
		var hi = 0, lo = 0;                          // final permutation of (R, L)
		t = FP_T[(R >>> 24) & 255]; hi |= t[0]; lo |= t[1];          t = FP_T[256 + ((R >>> 16) & 255)]; hi |= t[0]; lo |= t[1];
		t = FP_T[512 + ((R >>> 8) & 255)]; hi |= t[0]; lo |= t[1];   t = FP_T[768 + (R & 255)]; hi |= t[0]; lo |= t[1];
		t = FP_T[1024 + ((L >>> 24) & 255)]; hi |= t[0]; lo |= t[1]; t = FP_T[1280 + ((L >>> 16) & 255)]; hi |= t[0]; lo |= t[1];
		t = FP_T[1536 + ((L >>> 8) & 255)]; hi |= t[0]; lo |= t[1];  t = FP_T[1792 + (L & 255)]; hi |= t[0]; lo |= t[1];
		p0 = out[off] = (hi >>> 24) & 255; p1 = out[off + 1] = (hi >>> 16) & 255;
		p2 = out[off + 2] = (hi >>> 8) & 255; p3 = out[off + 3] = hi & 255;
		p4 = out[off + 4] = (lo >>> 24) & 255; p5 = out[off + 5] = (lo >>> 16) & 255;
		p6 = out[off + 6] = (lo >>> 8) & 255; p7 = out[off + 7] = lo & 255;
	}
	return out;
}

function base64ToBytes(s) {
	var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	var out = [], buf = 0, bits = 0;
	for (var i = 0; i < s.length; i++) {
		var c = chars.indexOf(s.charAt(i));
		if (c < 0) { continue; }
		buf = (buf << 6) | c; bits += 6;
		if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 0xFF); buf &= (1 << bits) - 1; }
	}
	return out;
}

// 480x480 baseline JPEG: four colour quadrants, white ring, white centre dot.
// On a round panel the whole white ring should be visible and nothing clipped.

// Fully transparent 480x480 RGBA PNG: the vendor software sends this to clear the overlay layer after init.
var OVERLAY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAeAAAAHgCAYAAAB91L6VAAADk0lEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADwaBKyAAEWSyeZAAAAAElFTkSuQmCC";

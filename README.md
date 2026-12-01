# TURZX 2.8" Round LCD plugin for SignalRGB (unofficial)

A community plugin that lets SignalRGB drive the **TURZX 2.8" round USB screen** (USB ID `1CBE:0028`, 480×480) as an LCD. Pick faces in SignalRGB's LCD tab and they show on the screen.

This is for the **USB** model. It is separate from SignalRGB's official serial-based Turzx plugin. Not affiliated with TURZX or SignalRGB.

## Install
1. Close the vendor TURZX software (it and this plugin can't both control the screen).
2. Copy `TURZX_2.8_Round_LCD.js` to `Documents\WhirlwindFX\Plugins`.
3. Restart SignalRGB. The screen appears as an LCD device; choose a face in the LCD tab.
4. Remove any other plugin that claims `1CBE:0028`.

## Settings
- **Max frames per second:** 5 / 10 / 15 / 20 / 30 / 45 / 60 (default 20). Higher costs more CPU. 60 is untested on most setups; the real rate also depends on how often SignalRGB calls the plugin.
- **JPEG quality:** 40–95 (default 80). Lower is lighter on CPU and USB.

## Logs
SignalRGB's log shows a startup line, the first frame's size, and a stats line each minute (frames sent, missing replies, average time per step). If frames stop, the plugin retries 3 times, then asks you to replug the USB cable.

## How it works
Frames come from `LCD.getFrame` as baseline JPEG and are sent with the screen's image command (0x65) in 512-byte DES-CBC encrypted packets. Every write is followed by reading the screen's reply; the screen stalls after ~10 s if replies go unread. Unchanged frames are skipped, and a still face is polled less often to save CPU.

## Status
Tested on one screen, by one person. Reports welcome: open an issue with your SignalRGB log.

## Changelog
- 1.3 – Max FPS up to 60
- 1.2 – cheaper change detection
- 1.1 – faster DES, idle polling, timings in stats
- 1.0 – first release

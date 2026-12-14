'use strict';
const MAX_KMH = 3, STALE_MS = 5000;

function watch(ctx, log, opts) {
    const strict = !!(opts && opts.strict), now = (opts && opts.now) || Date.now;
    let speed = null, at = 0;
    ctx.signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
        statusCarSpeed2: (v) => {
            const k = v && v.speedVehicleCentreOfGravity;
            if (typeof k === 'number' && k !== 65535) { speed = k * 0.015625; at = now(); }
        },
    }, log, { pollMs: 2000 }).then((s) => log && log.info('parked check: speed ' + (s.error ? 'error: ' + s.error : 'subscribed')));
    return {
        moving: () => (speed === null || (strict && now() - at > STALE_MS) ? strict : speed > MAX_KMH),
        speed: () => speed,
    };
}

module.exports = { watch, MAX_KMH, STALE_MS };

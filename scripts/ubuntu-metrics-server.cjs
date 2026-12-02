const http = require('http');
const fs = require('fs');
const os = require('os');

const PORT = Number(process.env.METRICS_PORT || 9105);
const TIMELINE_FILE = process.env.METRICS_TIMELINE_FILE || 'vm-metrics-series.json';

function readProcCpu() {
    try {
        const stat = fs.readFileSync('/proc/stat', 'utf8');
        const lines = stat.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].indexOf('cpu ') === 0) {
                const parts = lines[i].trim().split(/\s+/).slice(1).map(Number);
                // user(0), nice(1), system(2), idle(3), iowait(4), irq(5), softirq(6), steal(7)
                const idle = (parts[3] || 0) + (parts[4] || 0);
                let total = 0;
                for (let j = 0; j < parts.length; j++) {
                    if (!Number.isNaN(parts[j])) total += parts[j];
                }
                return { idle, total };
            }
        }
    } catch (_) {
        // Fallback a os.cpus() fuera de Linux
    }
    const cpus = os.cpus() || [];
    let idle = 0;
    let total = 0;
    for (let i = 0; i < cpus.length; i++) {
        const t = cpus[i].times;
        idle += t.idle;
        total += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    return { idle, total };
}

function readCpuInfo() {
    try {
        const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
        const lines = cpuinfo.split('\n');
        let cores = 0;
        let model = '';
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].indexOf('processor') === 0) cores++;
            if (!model && lines[i].indexOf('model name') === 0) {
                const idx = lines[i].indexOf(':');
                if (idx !== -1) model = lines[i].slice(idx + 1).trim();
            }
        }
        if (cores > 0) {
            return { cores, model: model || 'Ubuntu Linux CPU' };
        }
    } catch (_) {
        // Fallback a os.cpus()
    }
    const cpus = os.cpus() || [];
    return {
        cores: cpus.length || 1,
        model: (cpus[0] && cpus[0].model) ? cpus[0].model : 'Server CPU',
    };
}

function readMemory() {
    try {
        const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
        const lines = meminfo.split('\n');
        let totalKb = 0;
        let availKb = 0;
        let freeKb = 0;
        let buffersKb = 0;
        let cachedKb = 0;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.indexOf('MemTotal:') === 0) totalKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.indexOf('MemAvailable:') === 0) availKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.indexOf('MemFree:') === 0) freeKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.indexOf('Buffers:') === 0) buffersKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.indexOf('Cached:') === 0) cachedKb = parseInt(line.split(/\s+/)[1], 10);
        }
        if (totalKb > 0) {
            const effectiveAvailKb = availKb > 0 ? availKb : freeKb + buffersKb + cachedKb;
            const usedKb = Math.max(0, totalKb - effectiveAvailKb);
            return {
                memPct: Number(((usedKb / totalKb) * 100).toFixed(2)),
                memUsedMb: Number((usedKb / 1024).toFixed(1)),
                memTotalMb: Number((totalKb / 1024).toFixed(1)),
            };
        }
    } catch (_) {
        // Fallback genérico
    }
    const total = os.totalmem();
    const used = total - os.freemem();
    return {
        memPct: total > 0 ? Number(((used / total) * 100).toFixed(2)) : 0,
        memUsedMb: Number((used / (1024 * 1024)).toFixed(1)),
        memTotalMb: Number((total / (1024 * 1024)).toFixed(1)),
    };
}

function readLoad1m() {
    try {
        const loadavg = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
        const val = parseFloat(loadavg[0]);
        if (!Number.isNaN(val)) return Number(val.toFixed(2));
    } catch (_) {
        // Fallback a os.loadavg()
    }
    const avg = os.loadavg();
    return Number(((avg && avg[0]) || 0).toFixed(2));
}

const cpuInfo = readCpuInfo();
const startTime = Date.now();
const timeline = [];
let prevCpu = readProcCpu();

const initMem = readMemory();
let latestSnapshot = {
    timestamp: new Date().toISOString(),
    elapsedSec: 0,
    cpu: 0,
    memory: initMem.memPct,
    memUsedMb: initMem.memUsedMb,
    memTotalMb: initMem.memTotalMb,
    load: readLoad1m(),
    cores: cpuInfo.cores,
    hostname: os.hostname(),
};

function flushTimeline() {
    try {
        const payload = JSON.stringify(
            {
                hostname: os.hostname(),
                platform: os.type() + ' ' + os.release() + ' (' + os.arch() + ')',
                cores: cpuInfo.cores,
                cpuModel: cpuInfo.model,
                memTotalMb: latestSnapshot.memTotalMb,
                samplesCount: timeline.length,
                timeline,
            },
            null,
            2
        );
        const tmpFile = TIMELINE_FILE + '.tmp';
        fs.writeFileSync(tmpFile, payload, 'utf8');
        fs.renameSync(tmpFile, TIMELINE_FILE);
    } catch (_) {
        try {
            fs.writeFileSync(
                TIMELINE_FILE,
                JSON.stringify({
                    hostname: os.hostname(),
                    platform: os.type() + ' ' + os.release() + ' (' + os.arch() + ')',
                    cores: cpuInfo.cores,
                    cpuModel: cpuInfo.model,
                    memTotalMb: latestSnapshot.memTotalMb,
                    samplesCount: timeline.length,
                    timeline,
                }, null, 2),
                'utf8'
            );
        } catch (__) {
            // Ignorar error de escritura
        }
    }
}

function sampleMetrics() {
    const currCpu = readProcCpu();
    const deltaTotal = currCpu.total - prevCpu.total;
    const deltaIdle = currCpu.idle - prevCpu.idle;
    prevCpu = currCpu;

    const cpuPct =
        deltaTotal > 0
            ? Number(Math.max(0, Math.min(100, ((deltaTotal - deltaIdle) / deltaTotal) * 100)).toFixed(2))
            : latestSnapshot.cpu;

    const mem = readMemory();
    const load1 = readLoad1m();
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);

    latestSnapshot = {
        timestamp: new Date().toISOString(),
        elapsedSec,
        cpu: cpuPct,
        memory: mem.memPct,
        memUsedMb: mem.memUsedMb,
        memTotalMb: mem.memTotalMb,
        load: load1,
        cores: cpuInfo.cores,
        hostname: os.hostname(),
    };

    timeline.push(latestSnapshot);
    flushTimeline();
}

// Tomar primera muestra real tras 500ms (para tener un delta real de /proc/stat) y luego cada 2s
let interval = null;
setTimeout(() => {
    sampleMetrics();
    interval = setInterval(sampleMetrics, 2000);
}, 500);

const server = http.createServer((req, res) => {
    if (req.url === '/metrics' || req.url === '/') {
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(latestSnapshot));
        return;
    }
    if (req.url === '/timeline') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(timeline));
        return;
    }
    res.writeHead(404);
    res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(
        '[ubuntu-metrics] Escuchando en http://127.0.0.1:' +
            PORT +
            '/metrics (Host: ' +
            os.hostname() +
            ', Cores: ' +
            cpuInfo.cores +
            ', RAM Total: ' +
            initMem.memTotalMb +
            ' MB)'
    );
});

function shutdown() {
    if (interval) clearInterval(interval);
    if (timeline.length === 0) sampleMetrics();
    else flushTimeline();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 400);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

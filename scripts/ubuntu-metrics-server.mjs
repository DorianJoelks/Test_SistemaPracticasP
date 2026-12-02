import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';

const PORT = Number(process.env.METRICS_PORT || 9105);
const TIMELINE_FILE = process.env.METRICS_TIMELINE_FILE || 'vm-metrics-series.json';

function readProcCpu() {
    try {
        const stat = fs.readFileSync('/proc/stat', 'utf8');
        const cpuLine = stat.split('\n').find((l) => l.startsWith('cpu '));
        if (cpuLine) {
            const parts = cpuLine.trim().split(/\s+/).slice(1).map(Number);
            // user, nice, system, idle, iowait, irq, softirq, steal
            const idle = (parts[3] || 0) + (parts[4] || 0);
            const total = parts.reduce((acc, v) => acc + (Number.isNaN(v) ? 0 : v), 0);
            return { idle, total };
        }
    } catch (_) {
        // Fallback a os.cpus() si no está en Linux
    }
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
        idle += c.times.idle;
        total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
}

function readMemory() {
    try {
        const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
        let totalKb = 0;
        let availKb = 0;
        let freeKb = 0;
        let buffersKb = 0;
        let cachedKb = 0;
        for (const line of meminfo.split('\n')) {
            if (line.startsWith('MemTotal:')) totalKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.startsWith('MemAvailable:')) availKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.startsWith('MemFree:')) freeKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.startsWith('Buffers:')) buffersKb = parseInt(line.split(/\s+/)[1], 10);
            else if (line.startsWith('Cached:')) cachedKb = parseInt(line.split(/\s+/)[1], 10);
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
        memPct: Number(((used / total) * 100).toFixed(2)),
        memUsedMb: Number((used / (1024 * 1024)).toFixed(1)),
        memTotalMb: Number((total / (1024 * 1024)).toFixed(1)),
    };
}

let prevCpu = readProcCpu();
let latestSnapshot = {
    timestamp: new Date().toISOString(),
    elapsedSec: 0,
    cpu: 0,
    memory: 0,
    memUsedMb: 0,
    memTotalMb: 0,
    load: 0,
    cores: os.cpus().length,
    hostname: os.hostname(),
};

const startTime = Date.now();
const timeline = [];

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
    const load1 = Number((os.loadavg()[0] || 0).toFixed(2));
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);

    latestSnapshot = {
        timestamp: new Date().toISOString(),
        elapsedSec,
        cpu: cpuPct,
        memory: mem.memPct,
        memUsedMb: mem.memUsedMb,
        memTotalMb: mem.memTotalMb,
        load: load1,
        cores: os.cpus().length,
        hostname: os.hostname(),
    };

    timeline.push(latestSnapshot);
}

// Muestreo periódico cada 2 segundos
sampleMetrics();
const interval = setInterval(sampleMetrics, 2000);

function flushTimeline() {
    try {
        fs.writeFileSync(
            TIMELINE_FILE,
            JSON.stringify(
                {
                    hostname: os.hostname(),
                    platform: `${os.type()} ${os.release()} (${os.arch()})`,
                    cores: os.cpus().length,
                    cpuModel: os.cpus()[0]?.model || 'Ubuntu CPU',
                    samplesCount: timeline.length,
                    timeline,
                },
                null,
                2
            )
        );
    } catch (_) {
        // Ignorar errores de escritura al cerrar
    }
}

const flushInterval = setInterval(flushTimeline, 6000);

const server = http.createServer((req, res) => {
    if (req.url === '/metrics' || req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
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

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[ubuntu-metrics] Escuchando en http://127.0.0.1:${PORT}/metrics (Host: ${os.hostname()}, Cores: ${os.cpus().length})`);
});

function shutdown() {
    clearInterval(interval);
    clearInterval(flushInterval);
    flushTimeline();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

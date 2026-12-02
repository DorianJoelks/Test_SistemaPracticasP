const fs = require('fs');

const timelinePath = process.env.METRICS_TIMELINE_FILE || 'vm-metrics-series.json';
const k6JsonPath = 'stress-summary.json';
const k6MdPath = 'stress-summary.md';
const k6HtmlPath = 'stress-report.html';
const summaryOut = process.env.GITHUB_STEP_SUMMARY;

function fmt(val, decimals) {
    const d = decimals === undefined ? 2 : decimals;
    if (val === undefined || val === null || Number.isNaN(Number(val))) return 'N/A';
    return Number(val).toFixed(d);
}

function calcStats(values) {
    const nums = values.filter((v) => typeof v === 'number' && !Number.isNaN(v)).sort((a, b) => a - b);
    if (nums.length === 0) {
        return { min: null, avg: null, med: null, 'p(90)': null, 'p(95)': null, max: null };
    }
    const sum = nums.reduce((acc, v) => acc + v, 0);
    const pct = (p) => {
        const idx = (p / 100) * (nums.length - 1);
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        if (lo === hi) return nums[lo];
        return nums[lo] + (nums[hi] - nums[lo]) * (idx - lo);
    };
    return {
        min: nums[0],
        avg: sum / nums.length,
        med: pct(50),
        'p(90)': pct(90),
        'p(95)': pct(95),
        max: nums[nums.length - 1],
    };
}

function sparkBar(pct, width) {
    const w = width || 14;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const filled = Math.round((clamped / 100) * w);
    return '█'.repeat(filled) + '░'.repeat(w - filled);
}

function buildSvgTimeline(tl) {
    if (!tl || tl.length < 2) return '';
    const W = 860;
    const H = 240;
    const padL = 46;
    const padR = 20;
    const padT = 24;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xOf = (i) => padL + (i / (tl.length - 1)) * plotW;
    const yOf = (pct) => padT + plotH - (Math.max(0, Math.min(100, pct || 0)) / 100) * plotH;

    const cpuPts = tl.map((s, i) => fmt(xOf(i), 1) + ',' + fmt(yOf(s.cpu), 1)).join(' ');
    const memPts = tl.map((s, i) => fmt(xOf(i), 1) + ',' + fmt(yOf(s.memory), 1)).join(' ');

    const gridLines = [0, 25, 50, 75, 100]
        .map((g) => {
            const y = fmt(yOf(g), 1);
            return (
                '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#334155" stroke-dasharray="4 4" />' +
                '<text x="' + (padL - 8) + '" y="' + (Number(y) + 4) + '" fill="#94a3b8" font-size="11" text-anchor="end">' + g + '%</text>'
            );
        })
        .join('');

    const tickIndexes = [0, Math.floor((tl.length - 1) * 0.25), Math.floor((tl.length - 1) * 0.5), Math.floor((tl.length - 1) * 0.75), tl.length - 1];
    const xLabels = Array.from(new Set(tickIndexes))
        .map((idx) => {
            const x = fmt(xOf(idx), 1);
            return '<text x="' + x + '" y="' + (H - 10) + '" fill="#94a3b8" font-size="11" text-anchor="middle">' + tl[idx].elapsedSec + 's</text>';
        })
        .join('');

    return (
        '<h2>Gráfica Temporal de Consumo en Ubuntu (CPU % vs RAM %)</h2>' +
        '<div class="card" style="margin-bottom:24px;">' +
        '<div style="display:flex;gap:20px;margin-bottom:8px;font-size:13px;">' +
        '<span><strong style="color:#38bdf8;">● CPU (%)</strong></span>' +
        '<span><strong style="color:#c084fc;">● RAM (%)</strong></span>' +
        '</div>' +
        '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block;">' +
        gridLines +
        xLabels +
        '<polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="' + cpuPts + '" />' +
        '<polyline fill="none" stroke="#c084fc" stroke-width="2.5" points="' + memPts + '" />' +
        '</svg>' +
        '</div>'
    );
}

function rebuildHtmlReport(rawMetrics, summary, tlData) {
    const dur = summary.latencyMs || {};
    const phases = summary.phasesMs || {};
    const ttfb = phases.waiting_ttfb || {};
    const blocked = phases.blocked || {};
    const connecting = phases.connecting || {};
    const receiving = phases.receiving || {};
    const vm = summary.vmResources || {};
    const tl = (tlData && Array.isArray(tlData.timeline)) ? tlData.timeline : [];

    const thresholdsRows = Object.entries(rawMetrics || {})
        .filter((pair) => pair[1] && pair[1].thresholds)
        .reduce((acc, pair) => {
            const metricName = pair[0];
            const m = pair[1];
            Object.entries(m.thresholds).forEach((thPair) => {
                acc.push({ metricName, expr: thPair[0], ok: thPair[1].ok });
            });
            return acc;
        }, []);

    return (
        '<!DOCTYPE html>\n<html lang="es">\n<head>\n  <meta charset="UTF-8" />\n' +
        '  <title>Reporte Stress Test k6 + Recursos Ubuntu</title>\n' +
        '  <style>\n' +
        '    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }\n' +
        '    h1, h2 { color: #f8fafc; margin-top: 0; }\n' +
        '    .meta { color: #94a3b8; margin-bottom: 24px; font-size: 14px; }\n' +
        '    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 16px; margin-bottom: 24px; }\n' +
        '    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; }\n' +
        '    .card .label { font-size: 12px; color: #94a3b8; text-transform: uppercase; }\n' +
        '    .card .value { font-size: 24px; font-weight: 700; margin-top: 6px; color: #38bdf8; }\n' +
        '    .card .sub { font-size: 12px; color: #94a3b8; margin-top: 4px; }\n' +
        '    .card .value.ok { color: #4ade80; }\n' +
        '    .card .value.warn { color: #facc15; }\n' +
        '    .card .value.bad { color: #f87171; }\n' +
        '    .bar-bg { width: 100%; height: 10px; background: #0f172a; border-radius: 999px; overflow: hidden; margin-top: 8px; border: 1px solid #334155; }\n' +
        '    .bar-fill { height: 100%; background: linear-gradient(90deg, #38bdf8, #818cf8); }\n' +
        '    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 10px; overflow: hidden; margin-bottom: 24px; }\n' +
        '    th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #334155; font-size: 14px; }\n' +
        '    th { background: #0f172a; color: #94a3b8; font-weight: 600; }\n' +
        '    .badge-ok { color: #4ade80; font-weight: 600; }\n' +
        '    .badge-fail { color: #f87171; font-weight: 600; }\n' +
        '  </style>\n</head>\n<body>\n' +
        '  <h1>Reporte Exhaustivo de Stress Test (k6) + Recursos Ubuntu</h1>\n' +
        '  <div class="meta">Objetivo: <strong>' + summary.target + '</strong> | VUs Máximos: <strong>' + summary.maxVUs + '</strong> | Duración: <strong>' + fmt(summary.testDurationSec, 1) + 's</strong>' +
        (tlData && tlData.hostname ? ' | Servidor: <strong>' + tlData.hostname + ' (' + tlData.platform + ')</strong>' : '') + '</div>\n' +
        '  <div class="grid">\n' +
        '    <div class="card"><div class="label">Total Peticiones Frontend</div><div class="value">' + summary.throughput.totalRequests + '</div><div class="sub">' + fmt(summary.throughput.rps) + ' req/s</div></div>\n' +
        '    <div class="card"><div class="label">Tasa de Error HTTP</div><div class="value ' + (summary.errors.failedRatePct > 1 ? 'bad' : 'ok') + '">' + fmt(summary.errors.failedRatePct) + '%</div><div class="sub">Exitosas: ' + summary.errors.successfulRequests + '</div></div>\n' +
        '    <div class="card"><div class="label">Latencia p95 / p99</div><div class="value ' + (dur['p(95)'] > 300 ? 'bad' : 'ok') + '">' + fmt(dur['p(95)']) + ' ms</div><div class="sub">p99: ' + fmt(dur['p(99)']) + ' ms</div></div>\n' +
        '    <div class="card"><div class="label">TTFB p95</div><div class="value">' + fmt(ttfb['p(95)']) + ' ms</div><div class="sub">Prom: ' + fmt(ttfb.avg) + ' ms</div></div>\n' +
        '    <div class="card"><div class="label">CPU Servidor Ubuntu (Prom / Máx)</div><div class="value ' + (vm.cpuMaxPct > 85 ? 'bad' : vm.cpuMaxPct > 65 ? 'warn' : 'ok') + '">' + (vm.hasData ? fmt(vm.cpuAvgPct) + '% / ' + fmt(vm.cpuMaxPct) + '%' : 'Sin datos') + '</div><div class="sub">' + (vm.cores ? vm.cores + ' núcleos' : '') + ' | p95: ' + fmt(vm.cpuP95Pct) + '%</div><div class="bar-bg"><div class="bar-fill" style="width:' + Math.min(100, Math.max(0, vm.cpuMaxPct || 0)) + '%"></div></div></div>\n' +
        '    <div class="card"><div class="label">RAM Servidor Ubuntu (Prom / Máx)</div><div class="value ' + (vm.memMaxPct > 90 ? 'bad' : vm.memMaxPct > 75 ? 'warn' : 'ok') + '">' + (vm.hasData ? fmt(vm.memAvgPct) + '% / ' + fmt(vm.memMaxPct) + '%' : 'Sin datos') + '</div><div class="sub">' + (vm.memTotalMb ? fmt(vm.memUsedAvgMb, 0) + ' / ' + fmt(vm.memTotalMb, 0) + ' MB (Pico: ' + fmt(vm.memUsedMaxMb, 0) + ' MB)' : '') + '</div><div class="bar-bg"><div class="bar-fill" style="width:' + Math.min(100, Math.max(0, vm.memMaxPct || 0)) + '%"></div></div></div>\n' +
        '    <div class="card"><div class="label">Load Average (1m)</div><div class="value">' + (vm.hasData ? fmt(vm.loadAvg) + ' / ' + fmt(vm.loadMax) : 'N/A') + '</div><div class="sub">Prom / Máx (' + vm.samples + ' muestras)</div></div>\n' +
        '    <div class="card"><div class="label">Datos Recibidos</div><div class="value">' + fmt(summary.throughput.dataReceivedMB) + ' MB</div><div class="sub">Enviados: ' + fmt(summary.throughput.dataSentMB) + ' MB</div></div>\n' +
        '  </div>\n' +
        buildSvgTimeline(tl) +
        '  <h2>Consumo de Recursos del Servidor Ubuntu (CPU y RAM)</h2>\n' +
        '  <table>\n    <thead><tr><th>Recurso</th><th>Mínimo</th><th>Promedio</th><th>Mediana</th><th>p90</th><th>p95</th><th>Máximo</th></tr></thead>\n    <tbody>\n' +
        '      <tr><td>CPU Uso (%)</td><td>' + fmt(vm.cpuTrend.min) + '%</td><td>' + fmt(vm.cpuTrend.avg) + '%</td><td>' + fmt(vm.cpuTrend.med) + '%</td><td>' + fmt(vm.cpuTrend['p(90)']) + '%</td><td>' + fmt(vm.cpuTrend['p(95)']) + '%</td><td>' + fmt(vm.cpuTrend.max) + '%</td></tr>\n' +
        '      <tr><td>RAM Uso (%)</td><td>' + fmt(vm.memTrend.min) + '%</td><td>' + fmt(vm.memTrend.avg) + '%</td><td>' + fmt(vm.memTrend.med) + '%</td><td>' + fmt(vm.memTrend['p(90)']) + '%</td><td>' + fmt(vm.memTrend['p(95)']) + '%</td><td>' + fmt(vm.memTrend.max) + '%</td></tr>\n' +
        '      <tr><td>RAM Usada (MB)</td><td>' + fmt(vm.memMbTrend.min, 0) + ' MB</td><td>' + fmt(vm.memMbTrend.avg, 0) + ' MB</td><td>' + fmt(vm.memMbTrend.med, 0) + ' MB</td><td>' + fmt(vm.memMbTrend['p(90)'], 0) + ' MB</td><td>' + fmt(vm.memMbTrend['p(95)'], 0) + ' MB</td><td>' + fmt(vm.memMbTrend.max, 0) + ' MB</td></tr>\n' +
        '      <tr><td>Load Average (1m)</td><td>' + fmt(vm.loadTrend.min) + '</td><td>' + fmt(vm.loadTrend.avg) + '</td><td>' + fmt(vm.loadTrend.med) + '</td><td>' + fmt(vm.loadTrend['p(90)']) + '</td><td>' + fmt(vm.loadTrend['p(95)']) + '</td><td>' + fmt(vm.loadTrend.max) + '</td></tr>\n' +
        '    </tbody>\n  </table>\n' +
        '  <h2>Percentiles de Latencia y Fases HTTP (ms)</h2>\n' +
        '  <table>\n    <thead><tr><th>Métrica</th><th>Mín</th><th>Prom</th><th>Mediana</th><th>p90</th><th>p95</th><th>p99</th><th>p99.9</th><th>Máx</th></tr></thead>\n    <tbody>\n' +
        '      <tr><td>Total (http_req_duration)</td><td>' + fmt(dur.min) + '</td><td>' + fmt(dur.avg) + '</td><td>' + fmt(dur.med) + '</td><td>' + fmt(dur['p(90)']) + '</td><td>' + fmt(dur['p(95)']) + '</td><td>' + fmt(dur['p(99)']) + '</td><td>' + fmt(dur['p(99.9)']) + '</td><td>' + fmt(dur.max) + '</td></tr>\n' +
        '      <tr><td>TTFB (waiting)</td><td>' + fmt(ttfb.min) + '</td><td>' + fmt(ttfb.avg) + '</td><td>' + fmt(ttfb.med) + '</td><td>' + fmt(ttfb['p(90)']) + '</td><td>' + fmt(ttfb['p(95)']) + '</td><td>' + fmt(ttfb['p(99)']) + '</td><td>' + fmt(ttfb['p(99.9)']) + '</td><td>' + fmt(ttfb.max) + '</td></tr>\n' +
        '      <tr><td>Bloqueo / Cola (blocked)</td><td>' + fmt(blocked.min) + '</td><td>' + fmt(blocked.avg) + '</td><td>' + fmt(blocked.med) + '</td><td>' + fmt(blocked['p(90)']) + '</td><td>' + fmt(blocked['p(95)']) + '</td><td>' + fmt(blocked['p(99)']) + '</td><td>' + fmt(blocked['p(99.9)']) + '</td><td>' + fmt(blocked.max) + '</td></tr>\n' +
        '      <tr><td>Conexión TCP (connecting)</td><td>' + fmt(connecting.min) + '</td><td>' + fmt(connecting.avg) + '</td><td>' + fmt(connecting.med) + '</td><td>' + fmt(connecting['p(90)']) + '</td><td>' + fmt(connecting['p(95)']) + '</td><td>' + fmt(connecting['p(99)']) + '</td><td>' + fmt(connecting['p(99.9)']) + '</td><td>' + fmt(connecting.max) + '</td></tr>\n' +
        '      <tr><td>Recepción (receiving)</td><td>' + fmt(receiving.min) + '</td><td>' + fmt(receiving.avg) + '</td><td>' + fmt(receiving.med) + '</td><td>' + fmt(receiving['p(90)']) + '</td><td>' + fmt(receiving['p(95)']) + '</td><td>' + fmt(receiving['p(99)']) + '</td><td>' + fmt(receiving['p(99.9)']) + '</td><td>' + fmt(receiving.max) + '</td></tr>\n' +
        '    </tbody>\n  </table>\n' +
        '  <h2>Umbrales (Thresholds)</h2>\n' +
        '  <table>\n    <thead><tr><th>Métrica</th><th>Condición</th><th>Estado</th></tr></thead>\n    <tbody>\n' +
        thresholdsRows.map((r) => '      <tr><td>' + r.metricName + '</td><td>' + r.expr + '</td><td class="' + (r.ok ? 'badge-ok' : 'badge-fail') + '">' + (r.ok ? 'PASS' : 'FAIL') + '</td></tr>').join('\n') +
        '\n    </tbody>\n  </table>\n</body>\n</html>'
    );
}

function rebuildMarkdownSummary(rawMetrics, summary) {
    const dur = summary.latencyMs || {};
    const phases = summary.phasesMs || {};
    const ttfb = phases.waiting_ttfb || {};
    const vm = summary.vmResources || {};
    const thresholdsRows = Object.entries(rawMetrics || {})
        .filter((pair) => pair[1] && pair[1].thresholds)
        .reduce((acc, pair) => {
            const metricName = pair[0];
            const m = pair[1];
            Object.entries(m.thresholds).forEach((thPair) => {
                acc.push({ metricName, expr: thPair[0], ok: thPair[1].ok });
            });
            return acc;
        }, []);

    return [
        '## 📊 Resultados de Prueba de Estrés (k6) y Recursos Ubuntu',
        '**Objetivo:** `' + summary.target + '` | **VUs Máximos:** `' + summary.maxVUs + '` | **Duración:** `' + fmt(summary.testDurationSec, 1) + 's`',
        '',
        '### 🖥️ Consumo del Servidor Ubuntu (CPU y RAM)',
        '| Recurso | Mínimo | Promedio | Mediana | p95 | Máximo | Detalle |',
        '| :--- | :---: | :---: | :---: | :---: | :---: | :--- |',
        '| **CPU (%)** | ' + fmt(vm.cpuTrend.min) + '% | **' + fmt(vm.cpuTrend.avg) + '%** | ' + fmt(vm.cpuTrend.med) + '% | ' + fmt(vm.cpuTrend['p(95)']) + '% | **' + fmt(vm.cpuTrend.max) + '%** | ' + (vm.cores ? vm.cores + ' núcleos' : 'N/A') + ' |',
        '| **RAM (%)** | ' + fmt(vm.memTrend.min) + '% | **' + fmt(vm.memTrend.avg) + '%** | ' + fmt(vm.memTrend.med) + '% | ' + fmt(vm.memTrend['p(95)']) + '% | **' + fmt(vm.memTrend.max) + '%** | Total: ' + fmt(vm.memTotalMb, 0) + ' MB |',
        '| **RAM Usada (MB)** | ' + fmt(vm.memMbTrend.min, 0) + ' MB | **' + fmt(vm.memMbTrend.avg, 0) + ' MB** | ' + fmt(vm.memMbTrend.med, 0) + ' MB | ' + fmt(vm.memMbTrend['p(95)'], 0) + ' MB | **' + fmt(vm.memMbTrend.max, 0) + ' MB** | Muestras: ' + vm.samples + ' |',
        '| **Load Avg (1m)** | ' + fmt(vm.loadTrend.min) + ' | **' + fmt(vm.loadTrend.avg) + '** | ' + fmt(vm.loadTrend.med) + ' | ' + fmt(vm.loadTrend['p(95)']) + ' | **' + fmt(vm.loadTrend.max) + '** | Carga SO Linux |',
        '',
        '### ⚡ Rendimiento HTTP y Latencia',
        '| Indicador | Valor |',
        '| :--- | :--- |',
        '| **Peticiones Totales (Frontend)** | `' + summary.throughput.totalRequests + '` (`' + fmt(summary.throughput.rps) + ' req/s`) |',
        '| **Tasa de Fallo HTTP** | `' + fmt(summary.errors.failedRatePct) + '%` (Exitosas: `' + summary.errors.successfulRequests + '`, Red/Timeout: `' + summary.errors.networkOrTimeout + '`, 4xx: `' + summary.errors.http4xx + '`, 5xx: `' + summary.errors.http5xx + '`) |',
        '| **Latencia Total (avg / p95 / p99 / max)** | `' + fmt(dur.avg) + ' ms` / `' + fmt(dur['p(95)']) + ' ms` / `' + fmt(dur['p(99)']) + ' ms` / `' + fmt(dur.max) + ' ms` |',
        '| **TTFB Waiting (avg / p95 / max)** | `' + fmt(ttfb.avg) + ' ms` / `' + fmt(ttfb['p(95)']) + ' ms` / `' + fmt(ttfb.max) + ' ms` |',
        '| **Tráfico de Red** | Recibido: `' + fmt(summary.throughput.dataReceivedMB) + ' MB` / Enviado: `' + fmt(summary.throughput.dataSentMB) + ' MB` |',
        '',
        '### 🎯 Umbrales de Calidad (Thresholds)',
        '| Métrica | Condición | Estado |',
        '| :--- | :--- | :---: |',
        ...thresholdsRows.map((r) => '| `' + r.metricName + '` | `' + r.expr + '` | ' + (r.ok ? '✅ PASS' : '❌ FAIL') + ' |'),
        '',
    ].join('\n');
}

let tlData = null;
if (fs.existsSync(timelinePath)) {
    try {
        tlData = JSON.parse(fs.readFileSync(timelinePath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
        console.error('Error leyendo ' + timelinePath + ':', err.message);
    }
}

// Enriquecer / sincronizar reportes de k6 con la serie directa de /proc en Ubuntu
if (tlData && Array.isArray(tlData.timeline) && tlData.timeline.length > 0 && fs.existsSync(k6JsonPath)) {
    try {
        const parsedJson = JSON.parse(fs.readFileSync(k6JsonPath, 'utf8').replace(/^\uFEFF/, ''));
        const tl = tlData.timeline;

        const cpuStats = calcStats(tl.map((s) => s.cpu));
        const memStats = calcStats(tl.map((s) => s.memory));
        const memMbStats = calcStats(tl.map((s) => s.memUsedMb));
        const loadStats = calcStats(tl.map((s) => s.load));
        const lastSample = tl[tl.length - 1];

        const existingSamples = (parsedJson.summary && parsedJson.summary.vmResources && parsedJson.summary.vmResources.samples) || 0;
        if (parsedJson.summary && tl.length >= existingSamples) {
            parsedJson.summary.vmResources = {
                configured: true,
                hasData: true,
                samples: tl.length,
                cores: tlData.cores || lastSample.cores || null,
                cpuAvgPct: cpuStats.avg,
                cpuP95Pct: cpuStats['p(95)'],
                cpuMaxPct: cpuStats.max,
                memAvgPct: memStats.avg,
                memMaxPct: memStats.max,
                memUsedAvgMb: memMbStats.avg,
                memUsedMaxMb: memMbStats.max,
                memTotalMb: tlData.memTotalMb || lastSample.memTotalMb || null,
                loadAvg: loadStats.avg,
                loadMax: loadStats.max,
                load1mLast: lastSample.load,
                cpuTrend: cpuStats,
                memTrend: memStats,
                memMbTrend: memMbStats,
                loadTrend: loadStats,
            };

            const rawMetrics = (parsedJson.raw && parsedJson.raw.metrics) || {};
            fs.writeFileSync(k6JsonPath, JSON.stringify(parsedJson, null, 2), 'utf8');
            fs.writeFileSync(k6MdPath, rebuildMarkdownSummary(rawMetrics, parsedJson.summary), 'utf8');
            fs.writeFileSync(k6HtmlPath, rebuildHtmlReport(rawMetrics, parsedJson.summary, tlData), 'utf8');
        }
    } catch (err) {
        console.error('Error enriqueciendo resumen k6:', err.message);
    }
}

let output = '';
if (fs.existsSync(k6MdPath)) {
    output += fs.readFileSync(k6MdPath, 'utf8') + '\n\n';
} else {
    output += '## ⚠️ Reporte k6\nNo se encontró `stress-summary.md`.\n\n';
}

if (tlData && Array.isArray(tlData.timeline) && tlData.timeline.length > 0) {
    const tl = tlData.timeline;
    output += '### 📈 Evolución Temporal de CPU y RAM en `' + tlData.hostname + '`\n';
    output += '**SO:** `' + tlData.platform + '` | **CPU:** `' + tlData.cpuModel + '` (`' + tlData.cores + ' núcleos`) | **Muestras:** `' + tl.length + '`\n\n';

    const step = Math.max(1, Math.ceil(tl.length / 28));
    const sampled = tl.filter((_, idx) => idx % step === 0 || idx === tl.length - 1);

    const xLabels = sampled.map((s) => '"' + s.elapsedSec + 's"').join(', ');
    const cpuVals = sampled.map((s) => Number(s.cpu || 0).toFixed(1)).join(', ');
    const memVals = sampled.map((s) => Number(s.memory || 0).toFixed(1)).join(', ');

    output += '```mermaid\n';
    output += 'xychart-beta\n';
    output += '    title "Uso de CPU (%) y RAM (%) durante la Prueba de Estrés"\n';
    output += '    x-axis [' + xLabels + ']\n';
    output += '    y-axis "Porcentaje (%)" 0 --> 100\n';
    output += '    line "CPU %" [' + cpuVals + ']\n';
    output += '    line "RAM %" [' + memVals + ']\n';
    output += '```\n\n';

    output += '<details>\n<summary>🔎 Ver tabla detallada por intervalos de tiempo (CPU / RAM / Load)</summary>\n\n';
    output += '| Tiempo | CPU (%) | Barra CPU | RAM (%) | RAM Usada | Load (1m) |\n';
    output += '| :---: | :---: | :--- | :---: | :---: | :---: |\n';
    for (let i = 0; i < sampled.length; i++) {
        const s = sampled[i];
        output +=
            '| `' +
            s.elapsedSec +
            's` | **' +
            Number(s.cpu).toFixed(1) +
            '%** | `' +
            sparkBar(s.cpu, 14) +
            '` | **' +
            Number(s.memory).toFixed(1) +
            '%** | ' +
            s.memUsedMb +
            ' / ' +
            s.memTotalMb +
            ' MB | ' +
            s.load +
            ' |\n';
    }
    output += '\n</details>\n';

    // Persistir también el gráfico Mermaid y la tabla detallada dentro de stress-summary.md
    fs.writeFileSync(k6MdPath, output, 'utf8');
}

console.log(output);

if (summaryOut) {
    fs.appendFileSync(summaryOut, output + '\n', 'utf8');
}

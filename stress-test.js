import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';

// ============================================================================
// Configuración (sobrescribible vía variables de entorno: k6 run -e KEY=VAL)
// ============================================================================
const BASE_URL = (__ENV.BASE_URL || 'http://172.28.36.26:3000').replace(/\/+$/, '');
const TARGET_PATH = __ENV.TARGET_PATH || '/';
const MAX_VUS = Number(__ENV.MAX_VUS || 1500);
const METRICS_URL = __ENV.METRICS_URL || 'http://127.0.0.1:9105/metrics';
const METRICS_INTERVAL_SEC = Number(__ENV.METRICS_INTERVAL_SEC || 2);

// ============================================================================
// Métricas personalizadas para análisis exhaustivo
// ============================================================================
const ttfbDuration = new Trend('ttfb_duration', true);
const blockedDuration = new Trend('blocked_duration', true);
const connectDuration = new Trend('connect_duration', true);
const receivingDuration = new Trend('receiving_duration', true);
const responseSizeBytes = new Trend('response_size_bytes');

const slowResponses300 = new Rate('slow_responses_over_300ms');
const verySlowResponses1000 = new Rate('very_slow_responses_over_1000ms');

const successfulRequests = new Counter('successful_requests');
const httpErrors4xx = new Counter('http_errors_4xx');
const httpErrors5xx = new Counter('http_errors_5xx');
const networkOrTimeoutErrors = new Counter('network_or_timeout_errors');

// Métricas de CPU / Memoria del servidor Ubuntu
const vmCpuUsagePct = new Gauge('vm_cpu_usage_pct');
const vmCpuUsageTrend = new Trend('vm_cpu_usage_trend');
const vmMemUsagePct = new Gauge('vm_mem_usage_pct');
const vmMemUsageTrend = new Trend('vm_mem_usage_trend');
const vmMemUsedMbTrend = new Trend('vm_mem_used_mb_trend');
const vmMemTotalMbGauge = new Gauge('vm_mem_total_mb');
const vmCpuCoresGauge = new Gauge('vm_cpu_cores');
const vmLoad1m = new Gauge('vm_load_1m');
const vmLoad1mTrend = new Trend('vm_load_1m_trend');
const vmMetricsSamples = new Counter('vm_metrics_samples');

// Escenarios: carga principal + recolector de CPU/RAM del servidor Ubuntu
const scenarios = {
    stress_frontend: {
        executor: 'ramping-vus',
        startVUs: 0,
        stages: [
            { duration: '30s', target: Math.max(1, Math.round(MAX_VUS * 0.15)) }, // Warm-up
            { duration: '1m', target: Math.max(1, Math.round(MAX_VUS * 0.55)) },  // Rampa media
            { duration: '1m', target: MAX_VUS },                                   // Rampa al pico
            { duration: '3m', target: MAX_VUS },                                   // Carga sostenida
            { duration: '1m', target: 0 },                                         // Rampa de bajada
        ],
        gracefulRampDown: '30s',
        exec: 'frontendTraffic',
    },
};

if (METRICS_URL) {
    scenarios.vm_metrics_collector = {
        executor: 'constant-vus',
        vus: 1,
        duration: '6m30s',
        exec: 'collectVmMetrics',
        tags: { scenario: 'vm_metrics' },
    };
}

export const options = {
    scenarios,
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'p(99.9)'],
    thresholds: {
        'http_req_duration{scenario:stress_frontend}': ['p(95)<300', 'p(99)<800'],
        'http_req_waiting{scenario:stress_frontend}': ['p(95)<250'],
        'http_req_failed{scenario:stress_frontend}': ['rate<0.01'],
        'checks{scenario:stress_frontend}': ['rate>0.99'],
        'slow_responses_over_300ms': ['rate<0.05'],
    },
    discardResponseBodies: false,
    noConnectionReuse: false,
    userAgent: 'k6-stress-test/2.1',
};

// ============================================================================
// Escenario 1: Tráfico principal contra Next.js
// ============================================================================
export function frontendTraffic() {
    const res = http.get(`${BASE_URL}${TARGET_PATH}`, {
        timeout: '15s',
        tags: { name: 'GET_Frontend_Root', scenario: 'stress_frontend' },
    });

    const bodyStr = typeof res.body === 'string' ? res.body : '';
    const bodyBytes = res.body ? res.body.length : 0;

    // Registro de tiempos detallados por fase
    ttfbDuration.add(res.timings.waiting);
    blockedDuration.add(res.timings.blocked);
    connectDuration.add(res.timings.connecting);
    receivingDuration.add(res.timings.receiving);
    responseSizeBytes.add(bodyBytes);

    // Clasificación de latencia
    slowResponses300.add(res.timings.duration > 300);
    verySlowResponses1000.add(res.timings.duration > 1000);

    // Clasificación de estado HTTP / errores de red
    if (res.status === 0) {
        networkOrTimeoutErrors.add(1);
    } else if (res.status >= 200 && res.status < 400) {
        successfulRequests.add(1);
    } else if (res.status >= 400 && res.status < 500) {
        httpErrors4xx.add(1);
    } else if (res.status >= 500) {
        httpErrors5xx.add(1);
    }

    check(res, {
        'status es 200': (r) => r.status === 200,
        'duración < 300ms': (r) => r.timings.duration < 300,
        'TTFB < 250ms': (r) => r.timings.waiting < 250,
        'HTML no vacío y sin error Next.js': () =>
            bodyBytes > 0 &&
            !bodyStr.includes('Application error: a client-side exception') &&
            !bodyStr.includes('Internal Server Error'),
    }, { scenario: 'stress_frontend' });

    // Think time ligeramente variable (0.8s - 1.2s) para evitar sincronización artificial
    sleep(0.8 + Math.random() * 0.4);
}

// ============================================================================
// Escenario 2: Recolección de CPU y Memoria desde METRICS_URL
// Soporta endpoint JSON local del runner Ubuntu o Prometheus node_exporter
// ============================================================================
let prevCpuIdle = null;
let prevCpuTotal = null;

function parsePrometheusMetrics(text) {
    let idle = 0;
    let total = 0;
    let hasCpu = false;
    let cpuCores = new Set();
    let memTotal = 0;
    let memAvail = 0;
    let load1 = null;

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;

        if (line.startsWith('node_cpu_seconds_total{')) {
            const val = parseFloat(line.split(' ').pop());
            const cpuMatch = line.match(/cpu="([^"]+)"/);
            if (cpuMatch) cpuCores.add(cpuMatch[1]);
            if (!Number.isNaN(val)) {
                hasCpu = true;
                total += val;
                if (line.includes('mode="idle"')) {
                    idle += val;
                }
            }
        } else if (line.startsWith('node_memory_MemTotal_bytes ')) {
            memTotal = parseFloat(line.split(' ').pop());
        } else if (line.startsWith('node_memory_MemAvailable_bytes ')) {
            memAvail = parseFloat(line.split(' ').pop());
        } else if (line.startsWith('node_load1 ')) {
            load1 = parseFloat(line.split(' ').pop());
        }
    }

    let cpuPct = null;
    if (hasCpu) {
        if (prevCpuTotal !== null && total > prevCpuTotal) {
            const deltaTotal = total - prevCpuTotal;
            const deltaIdle = idle - prevCpuIdle;
            cpuPct = Math.max(0, Math.min(100, ((deltaTotal - deltaIdle) / deltaTotal) * 100));
        }
        prevCpuIdle = idle;
        prevCpuTotal = total;
    }

    const memPct = memTotal > 0 ? ((memTotal - memAvail) / memTotal) * 100 : null;
    const memUsedMb = memTotal > 0 ? (memTotal - memAvail) / (1024 * 1024) : null;
    const memTotalMb = memTotal > 0 ? memTotal / (1024 * 1024) : null;
    return { cpuPct, memPct, memUsedMb, memTotalMb, load1, cores: cpuCores.size || null };
}

export function collectVmMetrics() {
    const res = http.get(METRICS_URL, {
        timeout: '5s',
        tags: { name: 'GET_VM_Metrics', scenario: 'vm_metrics' },
    });

    if (res.status === 200 && typeof res.body === 'string') {
        const contentType = String(res.headers['Content-Type'] || res.headers['content-type'] || '');
        if (contentType.includes('application/json') || res.body.trim().startsWith('{')) {
            try {
                const json = JSON.parse(res.body);
                if (typeof json.cpu === 'number' && !Number.isNaN(json.cpu)) {
                    vmCpuUsagePct.add(json.cpu);
                    vmCpuUsageTrend.add(json.cpu);
                    vmMetricsSamples.add(1);
                }
                if (typeof json.memory === 'number' && !Number.isNaN(json.memory)) {
                    vmMemUsagePct.add(json.memory);
                    vmMemUsageTrend.add(json.memory);
                }
                if (typeof json.memUsedMb === 'number' && !Number.isNaN(json.memUsedMb)) {
                    vmMemUsedMbTrend.add(json.memUsedMb);
                }
                if (typeof json.memTotalMb === 'number' && !Number.isNaN(json.memTotalMb)) {
                    vmMemTotalMbGauge.add(json.memTotalMb);
                }
                if (typeof json.cores === 'number' && !Number.isNaN(json.cores)) {
                    vmCpuCoresGauge.add(json.cores);
                }
                if (typeof json.load === 'number' && !Number.isNaN(json.load)) {
                    vmLoad1m.add(json.load);
                    vmLoad1mTrend.add(json.load);
                }
            } catch (_) {
                // Ignorar JSON inválido en recolección auxiliar
            }
        } else {
            const parsed = parsePrometheusMetrics(res.body);
            if (parsed.cpuPct !== null) {
                vmCpuUsagePct.add(parsed.cpuPct);
                vmCpuUsageTrend.add(parsed.cpuPct);
                vmMetricsSamples.add(1);
            }
            if (parsed.memPct !== null) {
                vmMemUsagePct.add(parsed.memPct);
                vmMemUsageTrend.add(parsed.memPct);
            }
            if (parsed.memUsedMb !== null) {
                vmMemUsedMbTrend.add(parsed.memUsedMb);
            }
            if (parsed.memTotalMb !== null) {
                vmMemTotalMbGauge.add(parsed.memTotalMb);
            }
            if (parsed.cores !== null) {
                vmCpuCoresGauge.add(parsed.cores);
            }
            if (parsed.load1 !== null) {
                vmLoad1m.add(parsed.load1);
                vmLoad1mTrend.add(parsed.load1);
            }
        }
    }
    sleep(METRICS_INTERVAL_SEC);
}

// ============================================================================
// Generación de reporte exhaustivo (Consola + JSON + HTML + Markdown GitHub)
// ============================================================================
function fmt(val, decimals = 2) {
    if (val === undefined || val === null || Number.isNaN(val)) return 'N/A';
    return Number(val).toFixed(decimals);
}

function getMetricValues(data, name) {
    return (data.metrics && data.metrics[name] && data.metrics[name].values) || {};
}

function buildHtmlReport(data, summary) {
    const dur = summary.latencyMs;
    const ttfb = summary.phasesMs.waiting_ttfb;
    const vm = summary.vmResources;
    const thresholdsRows = Object.entries(data.metrics || {})
        .filter(([, m]) => m.thresholds)
        .flatMap(([metricName, m]) =>
            Object.entries(m.thresholds).map(([expr, th]) => ({
                metricName,
                expr,
                ok: th.ok,
            }))
        );

    return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Reporte Stress Test k6 - ${BASE_URL}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
    h1, h2 { color: #f8fafc; margin-top: 0; }
    .meta { color: #94a3b8; margin-bottom: 24px; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; }
    .card .label { font-size: 12px; color: #94a3b8; text-transform: uppercase; }
    .card .value { font-size: 24px; font-weight: 700; margin-top: 6px; color: #38bdf8; }
    .card .sub { font-size: 12px; color: #94a3b8; margin-top: 4px; }
    .card .value.ok { color: #4ade80; }
    .card .value.warn { color: #facc15; }
    .card .value.bad { color: #f87171; }
    .bar-bg { width: 100%; height: 10px; background: #0f172a; border-radius: 999px; overflow: hidden; margin-top: 8px; border: 1px solid #334155; }
    .bar-fill { height: 100%; background: linear-gradient(90deg, #38bdf8, #818cf8); }
    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 10px; overflow: hidden; margin-bottom: 24px; }
    th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #334155; font-size: 14px; }
    th { background: #0f172a; color: #94a3b8; font-weight: 600; }
    .badge-ok { color: #4ade80; font-weight: 600; }
    .badge-fail { color: #f87171; font-weight: 600; }
  </style>
</head>
<body>
  <h1>Reporte Exhaustivo de Stress Test (k6) + Recursos Ubuntu</h1>
  <div class="meta">Objetivo: <strong>${BASE_URL}${TARGET_PATH}</strong> | VUs Máximos: <strong>${MAX_VUS}</strong> | Duración: <strong>${fmt(summary.testDurationSec, 1)}s</strong></div>

  <div class="grid">
    <div class="card"><div class="label">Total Peticiones Frontend</div><div class="value">${summary.throughput.totalRequests}</div><div class="sub">${fmt(summary.throughput.rps)} req/s</div></div>
    <div class="card"><div class="label">Tasa de Error HTTP</div><div class="value ${summary.errors.failedRatePct > 1 ? 'bad' : 'ok'}">${fmt(summary.errors.failedRatePct)}%</div><div class="sub">Exitosas: ${summary.errors.successfulRequests}</div></div>
    <div class="card"><div class="label">Latencia p95 / p99</div><div class="value ${dur['p(95)'] > 300 ? 'bad' : 'ok'}">${fmt(dur['p(95)'])} ms</div><div class="sub">p99: ${fmt(dur['p(99)'])} ms</div></div>
    <div class="card"><div class="label">TTFB p95</div><div class="value">${fmt(ttfb['p(95)'])} ms</div><div class="sub">Prom: ${fmt(ttfb.avg)} ms</div></div>
    <div class="card">
      <div class="label">CPU Servidor Ubuntu (Prom / Máx)</div>
      <div class="value ${vm.cpuMaxPct > 85 ? 'bad' : vm.cpuMaxPct > 65 ? 'warn' : 'ok'}">${vm.hasData ? `${fmt(vm.cpuAvgPct)}% / ${fmt(vm.cpuMaxPct)}%` : 'Sin datos'}</div>
      <div class="sub">${vm.cores ? `${vm.cores} vCPUs` : ''} | p95: ${fmt(vm.cpuP95Pct)}%</div>
      <div class="bar-bg"><div class="bar-fill" style="width:${Math.min(100, Math.max(0, vm.cpuMaxPct || 0))}%"></div></div>
    </div>
    <div class="card">
      <div class="label">RAM Servidor Ubuntu (Prom / Máx)</div>
      <div class="value ${vm.memMaxPct > 90 ? 'bad' : vm.memMaxPct > 75 ? 'warn' : 'ok'}">${vm.hasData ? `${fmt(vm.memAvgPct)}% / ${fmt(vm.memMaxPct)}%` : 'Sin datos'}</div>
      <div class="sub">${vm.memTotalMb ? `${fmt(vm.memUsedAvgMb, 0)} / ${fmt(vm.memTotalMb, 0)} MB (Pico: ${fmt(vm.memUsedMaxMb, 0)} MB)` : ''}</div>
      <div class="bar-bg"><div class="bar-fill" style="width:${Math.min(100, Math.max(0, vm.memMaxPct || 0))}%"></div></div>
    </div>
    <div class="card"><div class="label">Load Average (1m)</div><div class="value">${vm.hasData ? `${fmt(vm.loadAvg)} / ${fmt(vm.loadMax)}` : 'N/A'}</div><div class="sub">Prom / Máx (${vm.samples} muestras)</div></div>
    <div class="card"><div class="label">Datos Recibidos</div><div class="value">${fmt(summary.throughput.dataReceivedMB)} MB</div><div class="sub">Enviados: ${fmt(summary.throughput.dataSentMB)} MB</div></div>
  </div>

  <h2>Consumo de Recursos del Servidor Ubuntu (CPU y RAM)</h2>
  <table>
    <thead><tr><th>Recurso</th><th>Mínimo</th><th>Promedio</th><th>Mediana</th><th>p90</th><th>p95</th><th>Máximo</th></tr></thead>
    <tbody>
      <tr><td>CPU Uso (%)</td><td>${fmt(vm.cpuTrend.min)}%</td><td>${fmt(vm.cpuTrend.avg)}%</td><td>${fmt(vm.cpuTrend.med)}%</td><td>${fmt(vm.cpuTrend['p(90)'])}%</td><td>${fmt(vm.cpuTrend['p(95)'])}%</td><td>${fmt(vm.cpuTrend.max)}%</td></tr>
      <tr><td>RAM Uso (%)</td><td>${fmt(vm.memTrend.min)}%</td><td>${fmt(vm.memTrend.avg)}%</td><td>${fmt(vm.memTrend.med)}%</td><td>${fmt(vm.memTrend['p(90)'])}%</td><td>${fmt(vm.memTrend['p(95)'])}%</td><td>${fmt(vm.memTrend.max)}%</td></tr>
      <tr><td>RAM Usada (MB)</td><td>${fmt(vm.memMbTrend.min, 0)} MB</td><td>${fmt(vm.memMbTrend.avg, 0)} MB</td><td>${fmt(vm.memMbTrend.med, 0)} MB</td><td>${fmt(vm.memMbTrend['p(90)'], 0)} MB</td><td>${fmt(vm.memMbTrend['p(95)'], 0)} MB</td><td>${fmt(vm.memMbTrend.max, 0)} MB</td></tr>
      <tr><td>Load Average (1m)</td><td>${fmt(vm.loadTrend.min)}</td><td>${fmt(vm.loadTrend.avg)}</td><td>${fmt(vm.loadTrend.med)}</td><td>${fmt(vm.loadTrend['p(90)'])}</td><td>${fmt(vm.loadTrend['p(95)'])}</td><td>${fmt(vm.loadTrend.max)}</td></tr>
    </tbody>
  </table>

  <h2>Percentiles de Latencia y Fases HTTP (ms)</h2>
  <table>
    <thead><tr><th>Métrica</th><th>Mín</th><th>Prom</th><th>Mediana</th><th>p90</th><th>p95</th><th>p99</th><th>p99.9</th><th>Máx</th></tr></thead>
    <tbody>
      <tr><td>Total (http_req_duration)</td><td>${fmt(dur.min)}</td><td>${fmt(dur.avg)}</td><td>${fmt(dur.med)}</td><td>${fmt(dur['p(90)'])}</td><td>${fmt(dur['p(95)'])}</td><td>${fmt(dur['p(99)'])}</td><td>${fmt(dur['p(99.9)'])}</td><td>${fmt(dur.max)}</td></tr>
      <tr><td>TTFB (waiting)</td><td>${fmt(ttfb.min)}</td><td>${fmt(ttfb.avg)}</td><td>${fmt(ttfb.med)}</td><td>${fmt(ttfb['p(90)'])}</td><td>${fmt(ttfb['p(95)'])}</td><td>${fmt(ttfb['p(99)'])}</td><td>${fmt(ttfb['p(99.9)'])}</td><td>${fmt(ttfb.max)}</td></tr>
      <tr><td>Bloqueo / Cola (blocked)</td><td>${fmt(summary.phasesMs.blocked.min)}</td><td>${fmt(summary.phasesMs.blocked.avg)}</td><td>${fmt(summary.phasesMs.blocked.med)}</td><td>${fmt(summary.phasesMs.blocked['p(90)'])}</td><td>${fmt(summary.phasesMs.blocked['p(95)'])}</td><td>${fmt(summary.phasesMs.blocked['p(99)'])}</td><td>${fmt(summary.phasesMs.blocked['p(99.9)'])}</td><td>${fmt(summary.phasesMs.blocked.max)}</td></tr>
      <tr><td>Conexión TCP (connecting)</td><td>${fmt(summary.phasesMs.connecting.min)}</td><td>${fmt(summary.phasesMs.connecting.avg)}</td><td>${fmt(summary.phasesMs.connecting.med)}</td><td>${fmt(summary.phasesMs.connecting['p(90)'])}</td><td>${fmt(summary.phasesMs.connecting['p(95)'])}</td><td>${fmt(summary.phasesMs.connecting['p(99)'])}</td><td>${fmt(summary.phasesMs.connecting['p(99.9)'])}</td><td>${fmt(summary.phasesMs.connecting.max)}</td></tr>
      <tr><td>Recepción (receiving)</td><td>${fmt(summary.phasesMs.receiving.min)}</td><td>${fmt(summary.phasesMs.receiving.avg)}</td><td>${fmt(summary.phasesMs.receiving.med)}</td><td>${fmt(summary.phasesMs.receiving['p(90)'])}</td><td>${fmt(summary.phasesMs.receiving['p(95)'])}</td><td>${fmt(summary.phasesMs.receiving['p(99)'])}</td><td>${fmt(summary.phasesMs.receiving['p(99.9)'])}</td><td>${fmt(summary.phasesMs.receiving.max)}</td></tr>
    </tbody>
  </table>

  <h2>Desglose de Errores y Respuestas Lentas</h2>
  <table>
    <thead><tr><th>Indicador</th><th>Valor</th></tr></thead>
    <tbody>
      <tr><td>Respuestas exitosas (2xx/3xx)</td><td>${summary.errors.successfulRequests}</td></tr>
      <tr><td>Errores de Red / Timeout (status 0)</td><td>${summary.errors.networkOrTimeout}</td></tr>
      <tr><td>Errores 4xx</td><td>${summary.errors.http4xx}</td></tr>
      <tr><td>Errores 5xx</td><td>${summary.errors.http5xx}</td></tr>
      <tr><td>Respuestas lentas (&gt; 300ms)</td><td>${fmt(summary.errors.slowOver300msPct)}%</td></tr>
      <tr><td>Respuestas muy lentas (&gt; 1000ms)</td><td>${fmt(summary.errors.verySlowOver1000msPct)}%</td></tr>
    </tbody>
  </table>

  <h2>Umbrales (Thresholds)</h2>
  <table>
    <thead><tr><th>Métrica</th><th>Condición</th><th>Estado</th></tr></thead>
    <tbody>
      ${thresholdsRows.map((r) => `<tr><td>${r.metricName}</td><td>${r.expr}</td><td class="${r.ok ? 'badge-ok' : 'badge-fail'}">${r.ok ? 'PASS' : 'FAIL'}</td></tr>`).join('')}
    </tbody>
  </table>
</body>
</html>`;
}

function buildMarkdownSummary(data, summary) {
    const dur = summary.latencyMs;
    const ttfb = summary.phasesMs.waiting_ttfb;
    const vm = summary.vmResources;
    const thresholdsRows = Object.entries(data.metrics || {})
        .filter(([, m]) => m.thresholds)
        .flatMap(([metricName, m]) =>
            Object.entries(m.thresholds).map(([expr, th]) => ({
                metricName,
                expr,
                ok: th.ok,
            }))
        );

    return [
        `## 📊 Resultados de Prueba de Estrés (k6) y Recursos Ubuntu`,
        `**Objetivo:** \`${summary.target}\` | **VUs Máximos:** \`${MAX_VUS}\` | **Duración:** \`${fmt(summary.testDurationSec, 1)}s\``,
        ``,
        `### 🖥️ Consumo del Servidor Ubuntu (CPU y RAM)`,
        `| Recurso | Mínimo | Promedio | Mediana | p95 | Máximo | Detalle |`,
        `| :--- | :---: | :---: | :---: | :---: | :---: | :--- |`,
        `| **CPU (%)** | ${fmt(vm.cpuTrend.min)}% | **${fmt(vm.cpuTrend.avg)}%** | ${fmt(vm.cpuTrend.med)}% | ${fmt(vm.cpuTrend['p(95)'])}% | **${fmt(vm.cpuTrend.max)}%** | ${vm.cores ? `${vm.cores} núcleos` : 'N/A'} |`,
        `| **RAM (%)** | ${fmt(vm.memTrend.min)}% | **${fmt(vm.memTrend.avg)}%** | ${fmt(vm.memTrend.med)}% | ${fmt(vm.memTrend['p(95)'])}% | **${fmt(vm.memTrend.max)}%** | Total: ${fmt(vm.memTotalMb, 0)} MB |`,
        `| **RAM Usada (MB)** | ${fmt(vm.memMbTrend.min, 0)} MB | **${fmt(vm.memMbTrend.avg, 0)} MB** | ${fmt(vm.memMbTrend.med, 0)} MB | ${fmt(vm.memMbTrend['p(95)'], 0)} MB | **${fmt(vm.memMbTrend.max, 0)} MB** | Muestras: ${vm.samples} |`,
        `| **Load Avg (1m)** | ${fmt(vm.loadTrend.min)} | **${fmt(vm.loadTrend.avg)}** | ${fmt(vm.loadTrend.med)} | ${fmt(vm.loadTrend['p(95)'])} | **${fmt(vm.loadTrend.max)}** | Carga SO Linux |`,
        ``,
        `### ⚡ Rendimiento HTTP y Latencia`,
        `| Indicador | Valor |`,
        `| :--- | :--- |`,
        `| **Peticiones Totales (Frontend)** | \`${summary.throughput.totalRequests}\` (\`${fmt(summary.throughput.rps)} req/s\`) |`,
        `| **Tasa de Fallo HTTP** | \`${fmt(summary.errors.failedRatePct)}%\` (Exitosas: \`${summary.errors.successfulRequests}\`, Red/Timeout: \`${summary.errors.networkOrTimeout}\`, 4xx: \`${summary.errors.http4xx}\`, 5xx: \`${summary.errors.http5xx}\`) |`,
        `| **Latencia Total (avg / p95 / p99 / max)** | \`${fmt(dur.avg)} ms\` / \`${fmt(dur['p(95)'])} ms\` / \`${fmt(dur['p(99)'])} ms\` / \`${fmt(dur.max)} ms\` |`,
        `| **TTFB Waiting (avg / p95 / max)** | \`${fmt(ttfb.avg)} ms\` / \`${fmt(ttfb['p(95)'])} ms\` / \`${fmt(ttfb.max)} ms\` |`,
        `| **Tráfico de Red** | Recibido: \`${fmt(summary.throughput.dataReceivedMB)} MB\` / Enviado: \`${fmt(summary.throughput.dataSentMB)} MB\` |`,
        ``,
        `### 🎯 Umbrales de Calidad (Thresholds)`,
        `| Métrica | Condición | Estado |`,
        `| :--- | :--- | :---: |`,
        ...thresholdsRows.map((r) => `| \`${r.metricName}\` | \`${r.expr}\` | ${r.ok ? '✅ PASS' : '❌ FAIL'} |`),
        ``,
    ].join('\n');
}

export function handleSummary(data) {
    const durationSec = (data.state && data.state.testRunDurationMs ? data.state.testRunDurationMs : 0) / 1000;
    const reqDur = getMetricValues(data, 'http_req_duration{scenario:stress_frontend}');
    const fallbackDur = Object.keys(reqDur).length ? reqDur : getMetricValues(data, 'http_req_duration');
    const reqFailed = getMetricValues(data, 'http_req_failed{scenario:stress_frontend}');
    const fallbackFailed = Object.keys(reqFailed).length ? reqFailed : getMetricValues(data, 'http_req_failed');

    const ttfb = getMetricValues(data, 'ttfb_duration');
    const blocked = getMetricValues(data, 'blocked_duration');
    const connecting = getMetricValues(data, 'connect_duration');
    const receiving = getMetricValues(data, 'receiving_duration');
    const dataRecv = getMetricValues(data, 'data_received');
    const dataSent = getMetricValues(data, 'data_sent');

    const vmCpu = getMetricValues(data, 'vm_cpu_usage_trend');
    const vmMem = getMetricValues(data, 'vm_mem_usage_trend');
    const vmMemMb = getMetricValues(data, 'vm_mem_used_mb_trend');
    const vmMemTotal = getMetricValues(data, 'vm_mem_total_mb');
    const vmCores = getMetricValues(data, 'vm_cpu_cores');
    const vmLoad = getMetricValues(data, 'vm_load_1m');
    const vmLoadTr = getMetricValues(data, 'vm_load_1m_trend');
    const samplesCount = getMetricValues(data, 'vm_metrics_samples').count || 0;

    const okCount = getMetricValues(data, 'successful_requests').count || 0;
    const errNet = getMetricValues(data, 'network_or_timeout_errors').count || 0;
    const err4xx = getMetricValues(data, 'http_errors_4xx').count || 0;
    const err5xx = getMetricValues(data, 'http_errors_5xx').count || 0;
    const frontendTotalReqs = okCount + errNet + err4xx + err5xx;

    const summary = {
        target: `${BASE_URL}${TARGET_PATH}`,
        maxVUs: MAX_VUS,
        testDurationSec: durationSec,
        throughput: {
            totalRequests: frontendTotalReqs,
            rps: durationSec > 0 ? frontendTotalReqs / durationSec : 0,
            dataReceivedMB: (dataRecv.count || 0) / (1024 * 1024),
            dataSentMB: (dataSent.count || 0) / (1024 * 1024),
        },
        latencyMs: fallbackDur,
        phasesMs: {
            blocked,
            connecting,
            waiting_ttfb: ttfb,
            receiving,
        },
        errors: {
            failedRatePct: (fallbackFailed.rate || 0) * 100,
            successfulRequests: okCount,
            networkOrTimeout: errNet,
            http4xx: err4xx,
            http5xx: err5xx,
            slowOver300msPct: (getMetricValues(data, 'slow_responses_over_300ms').rate || 0) * 100,
            verySlowOver1000msPct: (getMetricValues(data, 'very_slow_responses_over_1000ms').rate || 0) * 100,
        },
        vmResources: {
            configured: Boolean(METRICS_URL),
            hasData: samplesCount > 0,
            samples: samplesCount,
            cores: vmCores.value ?? null,
            cpuAvgPct: vmCpu.avg ?? null,
            cpuP95Pct: vmCpu['p(95)'] ?? null,
            cpuMaxPct: vmCpu.max ?? null,
            memAvgPct: vmMem.avg ?? null,
            memMaxPct: vmMem.max ?? null,
            memUsedAvgMb: vmMemMb.avg ?? null,
            memUsedMaxMb: vmMemMb.max ?? null,
            memTotalMb: vmMemTotal.value ?? null,
            loadAvg: vmLoadTr.avg ?? null,
            loadMax: vmLoadTr.max ?? null,
            load1mLast: vmLoad.value ?? null,
            cpuTrend: vmCpu,
            memTrend: vmMem,
            memMbTrend: vmMemMb,
            loadTrend: vmLoadTr,
        },
    };

    const vm = summary.vmResources;
    const lines = [
        '',
        '======================================================================',
        '         RESUMEN EXHAUSTIVO DE STRESS TEST (k6) + UBUNTU VM           ',
        '======================================================================',
        `Objetivo         : ${summary.target}`,
        `VUs Máximos      : ${MAX_VUS} | Duración: ${fmt(durationSec, 1)}s`,
        `Peticiones       : ${summary.throughput.totalRequests} (${fmt(summary.throughput.rps)} req/s)`,
        `Tráfico          : Recibido ${fmt(summary.throughput.dataReceivedMB)} MB | Enviado ${fmt(summary.throughput.dataSentMB)} MB`,
        '----------------------------------------------------------------------',
        'LATENCIA TOTAL (ms):',
        `  min=${fmt(fallbackDur.min)} | avg=${fmt(fallbackDur.avg)} | med=${fmt(fallbackDur.med)} | p90=${fmt(fallbackDur['p(90)'])} | p95=${fmt(fallbackDur['p(95)'])} | p99=${fmt(fallbackDur['p(99)'])} | max=${fmt(fallbackDur.max)}`,
        'FASES HTTP (avg / p95 / max ms):',
        `  Blocked (Cola) : ${fmt(blocked.avg)} / ${fmt(blocked['p(95)'])} / ${fmt(blocked.max)}`,
        `  Connect (TCP)  : ${fmt(connecting.avg)} / ${fmt(connecting['p(95)'])} / ${fmt(connecting.max)}`,
        `  TTFB (Waiting) : ${fmt(ttfb.avg)} / ${fmt(ttfb['p(95)'])} / ${fmt(ttfb.max)}`,
        `  Receiving      : ${fmt(receiving.avg)} / ${fmt(receiving['p(95)'])} / ${fmt(receiving.max)}`,
        '----------------------------------------------------------------------',
        'ERRORES Y SLA:',
        `  Tasa de fallo  : ${fmt(summary.errors.failedRatePct)}% | Exitosas: ${summary.errors.successfulRequests}`,
        `  Red/Timeouts   : ${summary.errors.networkOrTimeout} | 4xx: ${summary.errors.http4xx} | 5xx: ${summary.errors.http5xx}`,
        `  Lentas >300ms  : ${fmt(summary.errors.slowOver300msPct)}% | Muy lentas >1000ms: ${fmt(summary.errors.verySlowOver1000msPct)}%`,
        '----------------------------------------------------------------------',
        'RECURSOS SERVIDOR UBUNTU (CPU Y RAM):',
        vm.hasData
            ? [
                  `  CPU Uso        : avg=${fmt(vm.cpuAvgPct)}% | p95=${fmt(vm.cpuP95Pct)}% | max=${fmt(vm.cpuMaxPct)}% (${vm.cores || '?'} cores, ${vm.samples} muestras)`,
                  `  RAM Uso (%)    : avg=${fmt(vm.memAvgPct)}% | max=${fmt(vm.memMaxPct)}%`,
                  `  RAM Uso (MB)   : avg=${fmt(vm.memUsedAvgMb, 0)} MB | max=${fmt(vm.memUsedMaxMb, 0)} MB / Total=${fmt(vm.memTotalMb, 0)} MB`,
                  `  Load Avg (1m)  : avg=${fmt(vm.loadAvg)} | max=${fmt(vm.loadMax)} | último=${fmt(vm.load1mLast)}`,
              ].join('\n')
            : `  [Sin muestras de métricas] URL configurada: ${METRICS_URL || 'ninguna'}`,
        '======================================================================',
        '',
    ];

    return {
        stdout: lines.join('\n'),
        'stress-summary.json': JSON.stringify({ summary, raw: data }, null, 2),
        'stress-report.html': buildHtmlReport(data, summary),
        'stress-summary.md': buildMarkdownSummary(data, summary),
    };
}

import fs from 'node:fs';

const timelinePath = process.env.METRICS_TIMELINE_FILE || 'vm-metrics-series.json';
const k6MdPath = 'stress-summary.md';
const summaryOut = process.env.GITHUB_STEP_SUMMARY;

function sparkBar(pct, width = 18) {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const filled = Math.round((clamped / 100) * width);
    return '█'.repeat(filled) + '░'.repeat(width - filled);
}

let output = '';

if (fs.existsSync(k6MdPath)) {
    output += fs.readFileSync(k6MdPath, 'utf8') + '\n\n';
} else {
    output += '## ⚠️ Reporte k6\nNo se encontró `stress-summary.md` (es posible que k6 haya finalizado de forma inesperada).\n\n';
}

if (fs.existsSync(timelinePath)) {
    try {
        const raw = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
        const tl = Array.isArray(raw.timeline) ? raw.timeline : [];

        if (tl.length > 0) {
            output += `### 📈 Evolución Temporal de CPU y RAM en \`${raw.hostname}\`\n`;
            output += `**SO:** \`${raw.platform}\` | **CPU:** \`${raw.cpuModel}\` (\`${raw.cores} núcleos\`) | **Muestras:** \`${tl.length}\`\n\n`;

            // Reducir a máximo ~28 puntos representativos para que la tabla y gráfica Mermaid sean legibles
            const step = Math.max(1, Math.ceil(tl.length / 28));
            const sampled = tl.filter((_, idx) => idx % step === 0 || idx === tl.length - 1);

            const xLabels = sampled.map((s) => `"${s.elapsedSec}s"`).join(', ');
            const cpuVals = sampled.map((s) => Number(s.cpu || 0).toFixed(1)).join(', ');
            const memVals = sampled.map((s) => Number(s.memory || 0).toFixed(1)).join(', ');

            output += '```mermaid\n';
            output += 'xychart-beta\n';
            output += '    title "Uso de CPU (%) y RAM (%) durante la Prueba de Estrés"\n';
            output += `    x-axis [${xLabels}]\n`;
            output += '    y-axis "Porcentaje (%)" 0 --> 100\n';
            output += `    line "CPU %" [${cpuVals}]\n`;
            output += `    line "RAM %" [${memVals}]\n`;
            output += '```\n\n';

            output += '<details>\n<summary>🔎 Ver tabla detallada por intervalos de tiempo (CPU / RAM / Load)</summary>\n\n';
            output += '| Tiempo | CPU (%) | Barra CPU | RAM (%) | RAM Usada | Load (1m) |\n';
            output += '| :---: | :---: | :--- | :---: | :---: | :---: |\n';
            for (const s of sampled) {
                output += `| \`${s.elapsedSec}s\` | **${Number(s.cpu).toFixed(1)}%** | \`${sparkBar(s.cpu, 14)}\` | **${Number(s.memory).toFixed(1)}%** | ${s.memUsedMb} / ${s.memTotalMb} MB | ${s.load} |\n`;
            }
            output += '\n</details>\n';
        }
    } catch (err) {
        output += `\n> ⚠️ Error procesando \`${timelinePath}\`: ${err.message}\n`;
    }
}

console.log(output);

if (summaryOut) {
    fs.appendFileSync(summaryOut, output + '\n');
}

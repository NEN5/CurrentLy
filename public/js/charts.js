// Dependency-free SVG trend chart: thin line, soft area, light grid, hover readout.
// Drawn at the chart's real pixel width (1 SVG unit = 1 px), so text stays readable on phones and the
// x labels are thinned out to what fits. Points with value null (days that have not happened yet) are
// left empty: the x axis still covers them, the line just stops at the last real value.
function drawTrend(svg, points, onHover) {
  const W = Math.max(Math.round(svg.clientWidth) || 640, 260);
  const H = W < 480 ? 210 : 240;
  const p = { l: W < 480 ? 34 : 40, r: 14, t: 12, b: 30 };
  const n = points.length;
  const real = points.map((d, i) => ({ i, v: d.value })).filter(d => d.v !== null && d.v !== undefined);
  const lastReal = real.length ? real[real.length - 1].i : -1;
  const max = (Math.max(0, ...real.map(d => d.v)) || 1) * 1.15;
  const x = i => p.l + i * (W - p.l - p.r) / Math.max(n - 1, 1);
  const y = v => p.t + (1 - v / max) * (H - p.t - p.b);
  const line = real.map((d, k) => `${k ? 'L' : 'M'}${x(d.i).toFixed(1)},${y(d.v).toFixed(1)}`).join('');
  const area = real.length ? `${line}L${x(lastReal).toFixed(1)},${H - p.b}L${x(real[0].i).toFixed(1)},${H - p.b}Z` : '';
  const tickText = v => (max < 1 ? v.toFixed(2) : max < 10 ? v.toFixed(1) : String(Math.round(v)));

  let g = '';
  for (let k = 0; k <= 3; k++) {
    const v = max * k / 3, yy = y(v);
    g += `<line class="grid" x1="${p.l}" x2="${W - p.r}" y1="${yy}" y2="${yy}"/><text class="tick" x="${p.l - 6}" y="${yy + 4}" text-anchor="end">${tickText(v)}</text>`;
  }
  // x labels: spaced so they never overlap; the first sits under the first point
  const lw = Math.max(...points.map(d => String(d.label).length)) * 6.6 + 14; // rough label width in px
  const dx = (W - p.l - p.r) / Math.max(n - 1, 1);
  const step = Math.max(Math.ceil(lw / dx), 1); // neighbouring labels are at least one label-width apart
  const shown = [];
  for (let i = 0; i < n; i += step) shown.push(i);
  if (shown[shown.length - 1] !== n - 1) {
    // the last point is always labelled, right-aligned to the plot edge so it is never cut off
    const lastLeft = W - p.r + 4 - lw + 8;
    while (shown.length && x(shown[shown.length - 1]) + lw / 2 > lastLeft) shown.pop();
    shown.push(n - 1);
  }
  shown.forEach(i => {
    const anchor = i === n - 1 && n > 1 ? 'end' : 'middle';
    const tx = anchor === 'end' ? W - p.r + 4 : x(i);
    g += `<text class="tick" x="${tx.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}">${points[i].label}</text>`;
  });

  svg.style.height = H + 'px';
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = `<defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="var(--accent)" stop-opacity=".18"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    ${g}<path d="${area}" fill="url(#fill)"/><path class="line" d="${line}"/>
    <line class="cursor" y1="${p.t}" y2="${H - p.b}" visibility="hidden"/><circle class="dot" r="4" visibility="hidden"/>`;

  const cur = svg.querySelector('.cursor'), dot = svg.querySelector('.dot');
  svg.onpointermove = e => {
    if (lastReal < 0) return;
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * W / r.width;
    const i = Math.max(0, Math.min(lastReal, Math.round((px - p.l) / dx)));
    cur.setAttribute('x1', x(i)); cur.setAttribute('x2', x(i));
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(points[i].value));
    cur.setAttribute('visibility', 'visible'); dot.setAttribute('visibility', 'visible');
    onHover(points[i]);
  };
  svg.onpointerleave = () => { cur.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); onHover(null); };
}

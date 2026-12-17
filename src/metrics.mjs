// Same grouping for any UI. Keep raw occurrences for drill-down and use
// completed durations only. Ratings are independent of frequency and time.
export function summarize(report, source = 'all') {
  const runs = report.runs.filter((r) => source === 'all' || r.choice.source === source);
  const rooms = (list) => new Set(list.map((r) => r.room)).size;
  const byKey = new Map();
  for (const r of runs) {
    if (!byKey.has(r.key)) byKey.set(r.key, []);
    byKey.get(r.key).push(r);
  }
  const groups = [];
  for (const structure of report.structures) {
    const list = byKey.get(structure.key);
    if (!list) continue;
    const durations = list.filter((r) => r.outcome === 'completed').map((r) => r.duration).sort((a, b) => a - b);
    const k = Math.floor(durations.length / 2);
    const median = durations.length ? (durations.length % 2 ? durations[k] : (durations[k - 1] + durations[k]) / 2) : null;
    const ratings = { useful: 0, mixed: 0, unhelpful: 0 };
    for (const r of list) if (r.rating) ratings[r.rating]++;
    groups.push({ ...structure, runs: list, rooms: rooms(list), picks: rooms(list.filter((r) => r.choice.source === 'group')),
      completed: durations.length, median, ratings,
      skips: list.reduce((n, r) => n + r.skips, 0), revisions: list.reduce((n, r) => n + r.revisions, 0) });
  }
  groups.sort((a, b) => b.rooms - a.rooms || b.runs.length - a.runs.length || a.title.localeCompare(b.title));
  return { groups, rooms: rooms(runs), uses: runs.length, rated: runs.filter((r) => r.rating).length,
    legacy: rooms(runs.filter((r) => r.choice.source === 'legacy')) };
}

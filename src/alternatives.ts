type Seat = { id: string; row: string; number: number; status: string };
/** Suggests the closest contiguous block in the same or an adjacent row without holding it. */
export function findNearbySeats<T extends Seat>(seats: T[], requestedIds: string[]): T[] {
  const selected = requestedIds.map((id) => seats.find((seat) => seat.id === id));
  if (!selected.length || selected.some((seat) => !seat)) return [];
  const original = (selected as T[]).sort((a, b) => a.number - b.number), row = original[0].row;
  if (original.some((seat, index) => seat.row !== row || (index > 0 && seat.number !== original[index - 1].number + 1))) return [];
  const rows = [...new Set(seats.map((seat) => seat.row))].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const origin = rows.indexOf(row), candidates: { seats: T[]; rowDistance: number; seatDistance: number }[] = [];
  for (const [index, label] of rows.entries()) {
    if (Math.abs(index - origin) > 1) continue;
    const available = seats.filter((seat) => seat.row === label && seat.status === "AVAILABLE").sort((a, b) => a.number - b.number);
    for (let start = 0; start + original.length <= available.length; start++) {
      const group = available.slice(start, start + original.length);
      if (group.some((seat, offset) => offset > 0 && seat.number !== group[offset - 1].number + 1)) continue;
      candidates.push({ seats: group, rowDistance: Math.abs(index - origin), seatDistance: Math.abs(group[0].number - original[0].number) });
    }
  }
  candidates.sort((a, b) => a.rowDistance - b.rowDistance || a.seatDistance - b.seatDistance || a.seats[0].number - b.seats[0].number);
  return candidates[0]?.seats ?? [];
}

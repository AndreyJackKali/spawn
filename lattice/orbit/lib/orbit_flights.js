// Room indexes, display numbers and flight stops are different namespaces.
// Only a separate, server-authenticated convoy event can create a Join control.
export function flightInvitation(event, state, resolveStop) {
  const { currentStop, mpStatus: roster, roomInTransit } = state;
  if (!event || !roster?.room || !roster.selfId || roomInTransit ||
      !Number.isInteger(currentStop) || event.startRoom !== currentStop ||
      !Number.isInteger(event.dest) || event.dest < 1 || event.dest > 120 ||
      event.dest === currentStop || !Number.isSafeInteger(event.startedAt) ||
      !Array.isArray(event.members) || !event.members.includes(roster.selfId)) return null;
  const pilot = roster.peers?.find(p => p.id === event.by);
  const dest = resolveStop?.(event.dest);
  if (!pilot || !dest) return null;
  return {
    id: `flight:${pilot.id}:${event.startedAt}`, room: roster.room, who: pilot.name,
    text: `Flying to ${dest.num} · ${dest.name}`, flightStop: event.dest,
  };
}

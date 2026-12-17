export function next(job) {
  if (job === "archived") return "STOP"
  if (job === "busy") return "DEFER"
  return "RUN"
}

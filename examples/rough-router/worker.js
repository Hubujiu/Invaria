import {next as decide} from "./queue.js"

export function consume(job) {
  const state = decide(job)
  if (state === "RUN") return 1
  if (state === "STOP") return 0
}

export function consumeAll(job) {
  const state = decide(job)
  if (state === "RUN") return 1
  if (state === "STOP") return 0
  return -1
}

export function dynamically(decide, job) {
  const state = decide(job)
  if (state === "RUN") return 1
}

export function fixedInput() {
  const state = decide("regular")
  if (state === "RUN") return 1
}

import { EventEmitter } from "node:events";
// PostgreSQL state and periodic polling remain authoritative across replicas.
export const socialWakeups = new EventEmitter();

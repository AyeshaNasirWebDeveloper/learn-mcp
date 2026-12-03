// Must be the FIRST import of every widget (see mount.tsx and main.tsx).
//
// Zod probes `new Function` once, when the first object schema is created,
// to decide whether it may compile fast parsers. The host's CSP forbids eval,
// so that probe shows up as a CSP violation (seen in the local preview), even
// though Zod catches it. jitless tells Zod not to probe; parsing works the same.
// It has to run before ANY module creates a schema (ext-apps creates its
// message schemas when it is imported), so it lives in its own module.
import { config } from "zod";

config({ jitless: true });

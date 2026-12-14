import { runMonitor } from "./monitor.js";

// Scheduled entry point. All of the rules live in monitor.ts.
export default {
  async scheduled(_controller, env) {
    const outcome = await runMonitor({
      origin: env.API_ORIGIN,
      request: (input, init) => fetch(input, init),
      store: {
        read: (key) => env.STATE.get(key),
        write: (key, value) => env.STATE.put(key, value),
        remove: (key) => env.STATE.delete(key),
      },
      notify: async ({ subject, text }) => {
        await env.ALERT_EMAIL.send({
          from: env.ALERT_FROM,
          to: env.ALERT_TO,
          subject,
          text,
        });
      },
    });
    console.log(JSON.stringify({ event: "health-check", ...outcome }));
  },
} satisfies ExportedHandler<Env>;

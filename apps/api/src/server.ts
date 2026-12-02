import { bootstrap } from "./bootstrap.js";

const { app, worker, store } = await bootstrap();
setInterval(() => void store.purgeExpiredContacts(), 3_600_000);
setInterval(() => void worker.tick(), 1000);
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
console.log(JSON.stringify({ level: "info", msg: "api listening", port, env: process.env.ENV ?? "LOCAL" }));

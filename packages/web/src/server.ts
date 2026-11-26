import { startServer } from "./app.js";

const app = await startServer();
const close = async () => app.close();
process.on("SIGINT", close);
process.on("SIGTERM", close);

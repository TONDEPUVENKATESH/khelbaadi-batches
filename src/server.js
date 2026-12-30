const path = require("path");
const { createApp } = require("./app");

const port = process.env.PORT || 3000;
const dbPath = path.join(__dirname, "..", "data", "batches.db");
const { server } = createApp({ dbPath });

server.listen(port, () => {
  console.log(`Batch booking app running at http://localhost:${port}`);
});
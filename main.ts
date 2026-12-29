// Sandbox entrypoint for predicted-crypto-week-02.
// The sandbox is network-isolated and scores nothing this program computes:
// it only needs the bind-by-receipt file delivered byte-for-byte, twice,
// so the grader can verify the predicted.gg agent this entry is bound to.
// The live trading bot lives in node/bot.mjs and runs on our own machine.
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("/output", { recursive: true });
copyFileSync("/bot/PREDICTED.json", "/output/PREDICTED.json");
console.log("PREDICTED.json copied to /output");

// Feeds scripted answers to index.js promptArgs() (the --setup questions) and prints the questions asked
// after the five WEB ones, plus the resulting arguments object. Run from the repo after `yarn install`:
//   DISPLAY=:0 node .claude/skills/mqtt-test/setup-prompts.js '["","","","","","y","mqtts://h:8883","/c/ca.crt","/c/c.crt","/c/c.key","","",""]'
// An empty answer takes the default. DISPLAY must be set (any value) to get past the startup check.
const Module = require("module");
const fs = require("fs");
const path = require("path");
const { PassThrough } = require("stream");
const repo = path.resolve(__dirname, "../../..");
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === "electron") {
    return { app: { whenReady: () => new Promise(() => {}), exit() {}, getPath: () => "/nonexistent", commandLine: { appendSwitch() {} } }, powerMonitor: { on() {} } };
  }
  if (req.startsWith("./js/") || req === "bonjour-service" || req === "electron-log") return {};
  return origLoad(req, parent, isMain);
};
const file = path.join(repo, "index.js");
const m = new Module(file, null);
m.filename = file;
m.paths = Module._nodeModulePaths(repo);
m._compile(fs.readFileSync(file, "utf8") + "\nmodule.exports = { promptArgs };", file);
const answers = JSON.parse(process.argv[2] || "[]");
const input = new PassThrough();
const output = new PassThrough();
const asked = [];
output.on("data", (d) => {
  const t = d.toString();
  if (t.trim()) {
    asked.push(t.trim().split("\n")[0]);
    input.write((answers.shift() ?? "") + "\n");
  }
});
m.exports.promptArgs({ stdin: input, stdout: output }, { ip: "1.2.3.4" }).then((a) => {
  console.log("PROMPTS:", asked.slice(5).join(" | "));
  console.log("ARGS:", JSON.stringify(a));
  process.exit(0);
});

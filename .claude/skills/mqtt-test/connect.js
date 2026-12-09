// Drives TouchKio's real js/integration.js init() against a broker, with electron and hardware stubbed,
// and prints what was sent. Run from the repo after `yarn install`:
//   node .claude/skills/mqtt-test/connect.js '{"mqtt_url":"mqtts://localhost:18883","mqtt_cert":"...","mqtt_key":"..."}'
// Output lines: "MQTT Connecting: ...", "OPTIONS username=... password=... cert= key= ca=",
//               "RESULT connected publish=ok" | "RESULT error <msg>" | "RESULT init-aborted quit=true" | "RESULT timeout"
const Module = require("module");
const path = require("path");
const Events = require("events");
const repo = path.resolve(__dirname, "../../..");
const origLoad = Module._load;
let quitCalled = false;
Module._load = function (req, parent, isMain) {
  if (req === "electron") return { app: { quit: () => ((quitCalled = true), false), getName: () => "touchkio" } };
  if (req === "./hardware" && parent && parent.filename.startsWith(path.join(repo, "js"))) {
    return { getModel: () => "Test", getVendor: () => "Test", getHostName: () => "testhost", getSerialNumber: () => "ABC123456" };
  }
  return origLoad(req, parent, isMain);
};
global.APP = { name: "touchkio", title: "TouchKio", version: "test", homepage: "x", exiting: false };
global.EVENTS = new Events();
global.ARGS = JSON.parse(process.argv[2] || "{}");
const integration = require(path.join(repo, "js/integration.js"));
(async () => {
  const ok = await integration.init();
  if (!global.INTEGRATION.client) {
    console.log(`RESULT init-aborted quit=${quitCalled} ok=${ok}`);
    process.exit(0);
  }
  const c = INTEGRATION.client;
  const o = c.options;
  console.log(
    `OPTIONS username=${JSON.stringify(o.username)} password=${o.password === undefined ? "undefined" : "set"} ` +
      `cert=${!!o.cert} key=${!!o.key} ca=${!!o.ca}`,
  );
  c.removeAllListeners("connect"); // skip the entity setup, which needs the real hardware module
  c.on("connect", () => {
    c.publish("touchkio/harness", "hello", { qos: 1 }, (err) => {
      console.log(`RESULT connected publish=${err ? err.message : "ok"}`);
      c.end(true, () => process.exit(0));
    });
  });
  c.on("error", (e) => {
    console.log(`RESULT error ${e.message}`);
    c.end(true, () => process.exit(0));
  });
  setTimeout(() => (console.log("RESULT timeout"), process.exit(0)), 6000);
})();

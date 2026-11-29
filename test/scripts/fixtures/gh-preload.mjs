// This preload intercepts every subprocess request made by the deploy wrapper.
// Commands are reported to the parent test, never executed.
Bun.spawn = (cmd) => {
  if (cmd[0] !== "gh") throw new Error("Unexpected command: " + cmd[0]);
  console.error("DEPLOY_TEST_GH " + JSON.stringify(cmd));
  let output = "";
  let status = 0;
  const conclusion = process.env.DEPLOY_TEST_CONCLUSION;
  if (cmd[1] === "workflow" && cmd[2] === "run") {
    if (conclusion !== "no-url") output = "https://github.com/floor/vlist.io/actions/runs/123";
  } else if (cmd[1] === "run" && cmd[2] === "watch") {
    status = conclusion === "failure" ? 1 : 0;
  } else throw new Error("Unexpected gh command: " + JSON.stringify(cmd));
  return {
    stdout: new Blob([output]).stream(),
    stderr: new Blob([]).stream(),
    exited: Promise.resolve(status),
  };
};

// Intercept every gh call so the deploy wrapper cannot dispatch a real workflow.
Bun.spawn = (command) => {
  if (command[0] !== "gh") throw new Error("Unexpected command: " + command[0]);
  console.error("DEPLOY_TEST_GH " + JSON.stringify(command));
  if (command[1] === "workflow" && command[2] === "run") {
    return {
      stdout: new Blob([process.env.DEPLOY_TEST_URL]).stream(),
      exited: Promise.resolve(0),
    };
  }
  if (command[1] === "run" && command[2] === "watch") {
    return { exited: Promise.resolve(Number(process.env.DEPLOY_TEST_STATUS)) };
  }
  throw new Error("Unexpected gh command: " + JSON.stringify(command));
};

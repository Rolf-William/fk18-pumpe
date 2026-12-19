// FK18-vakt: starter fk18_logger (script id 1) igjen hvis det har stoppet.
// Installeres som eget script på Shelly EM, med «Run on startup» på.
let LOGGER_ID = 1;
Timer.set(60000, true, function () {
  Shelly.call("Script.GetStatus", { id: LOGGER_ID }, function (r, err) {
    if (err === 0 && r && r.running === false) {
      print("FK18-vakt: logger stoppet" + (r.errors ? " (" + JSON.stringify(r.errors) + ")" : "") + ", starter på nytt");
      Shelly.call("Script.Start", { id: LOGGER_ID });
    }
  });
});

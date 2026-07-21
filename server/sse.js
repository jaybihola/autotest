function startSSE(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('\n');
}

function sendSSE(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// Streams a run's events to res: replays everything recorded so far, then live-forwards new events.
// Ends the response once the run finishes, so a client that connects after completion still gets a
// full replay + immediate close rather than hanging open.
function streamRun(req, res, run) {
  startSSE(res);

  for (const event of run.events) {
    sendSSE(res, event);
  }

  if (run.status !== 'running') {
    sendSSE(res, { type: 'stream:end' });
    res.end();
    return;
  }

  const onEvent = (event) => {
    sendSSE(res, event);
    if (event.type === 'run:done' || event.type === 'run:error') {
      sendSSE(res, { type: 'stream:end' });
      res.end();
    }
  };
  run.emitter.on('event', onEvent);
  req.on('close', () => run.emitter.off('event', onEvent));
}

export { startSSE, sendSSE, streamRun };

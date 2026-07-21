assert(response.status).toBe(200);
assert(response.body.args.foo).toBe('bar');
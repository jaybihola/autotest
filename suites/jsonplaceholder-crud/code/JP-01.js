assert(response.status).toBe(200);
assert(response.body.id).toBe(1);
assert(typeof response.body.title).toBe('string');
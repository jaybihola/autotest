assert(response.status).toBe(200);
assert(response.body.json.note).toBe('hello from autotest');
assert(response.status).toBe(200);
assert(response.body.json.scenario).toBe('baseline');
assert(response.body.json.value).toBe(42);
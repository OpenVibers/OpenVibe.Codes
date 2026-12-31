'use strict';

require('./helpers/hermetic-server');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { apiAgent } = require('../harness/adapters/api');
const { check, done } = require('./helpers/boot');

const completion = (content = 'done', finishReason = 'stop', calls) => ({
    choices: [{ finish_reason: finishReason, message: { role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) } }],
    usage: { prompt_tokens: 12, completion_tokens: 7 },
    x_openvibe: { resolved_model: 'fixture/resolved', receipt_id: 'receipt_fixture', cost_usd: 0.01 },
});
const response = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
// fetch() has already returned headers; the failure occurs while consuming the actual Response body.
const resetBody = () => new Response(new ReadableStream({
    pull(controller) { controller.error(new TypeError('terminated', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })); },
}));
const writeCall = [{ id: 'write_1', type: 'function', function: {
    name: 'write_file', arguments: JSON.stringify({ path: 'answer.txt', content: 'unfinished' }),
} }];

async function run(work, fetchImpl, { exchange = false, signal, onEvent } = {}) {
    let saved;
    const adapter = apiAgent({ id: 'fixture', name: 'Fixture', model: 'fixture/model',
        ...(exchange ? { exchange: { baseUrl: 'https://exchange.example.test', key: 'fixture-key' } } : { baseUrl: 'https://api.example.test' }),
    });
    const events = [];
    for await (const event of adapter.start({ prompt: 'finish', cwd: work, permission: 'edit', signal }, {
        env: { OPENVIBE_CODES_RETRY_MS: '0' }, fetch: fetchImpl,
        sessions: { save(id, data) { saved = structuredClone(data); } },
    })) {
        events.push(event);
        onEvent?.(event);
    }
    const results = events.filter((event) => event.type === 'result');
    assert.strictEqual(results.length, 1, 'one terminal result');
    return { events, result: results[0], saved };
}

(async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-completion-'));
    try {
        await check('a reset after HTTP headers retries the same buffered turn once', async () => {
            const requests = [];
            const { events, result, saved } = await run(work, async (url, init) => {
                requests.push(init.body);
                return requests.length === 1 ? resetBody() : response(completion());
            });
            assert.strictEqual(result.is_error, false);
            assert.strictEqual(requests.length, 2);
            assert.strictEqual(requests[0], requests[1]);
            assert.strictEqual(events.filter((event) => event.subtype === 'warning').length, 1);
            assert.strictEqual(saved.messages.filter((message) => message.role === 'assistant').length, 1);
            assert.strictEqual(result.usage.output_tokens, 7);
        });

        await check('repeated body resets exhaust the existing one-retry budget', async () => {
            let requests = 0;
            const { result } = await run(work, async () => { requests++; return resetBody(); });
            assert.strictEqual(requests, 2);
            assert.strictEqual(result.is_error, true);
            assert.match(result.result, /terminated/);
        });

        await check('malformed JSON is terminal without retrying', async () => {
            let requests = 0;
            const { result } = await run(work, async () => { requests++; return new Response('{'); });
            assert.strictEqual(requests, 1);
            assert.strictEqual(result.is_error, true);
        });

        await check('a non-retryable HTTP refusal stays terminal even if its body fails', async () => {
            let requests = 0;
            const { result } = await run(work, async () => {
                requests++;
                return new Response(resetBody().body, { status: 400 });
            });
            assert.strictEqual(requests, 1);
            assert.strictEqual(result.is_error, true);
            assert.match(result.result, /HTTP 400/);
        });

        await check('stop during body reading never starts a retry', async () => {
            const controller = new AbortController();
            let requests = 0;
            const { result } = await run(work, async () => {
                requests++;
                return new Response(new ReadableStream({ pull(stream) {
                    controller.abort();
                    stream.error(new DOMException('aborted', 'AbortError'));
                } }));
            }, { signal: controller.signal });
            assert.strictEqual(requests, 1);
            assert.strictEqual(result.is_error, true);
            assert.match(result.result, /stopped/);
        });

        await check('stop on the retry warning prevents the next request', async () => {
            const controller = new AbortController();
            let requests = 0;
            const { result } = await run(work, async () => { requests++; return resetBody(); }, {
                signal: controller.signal,
                onEvent(event) { if (event.subtype === 'warning') controller.abort(); },
            });
            assert.strictEqual(requests, 1);
            assert.strictEqual(result.is_error, true);
            assert.match(result.result, /stopped/);
        });

        await check('retrying a later body does not replay earlier completed tools', async () => {
            let requests = 0;
            const { events, result } = await run(work, async () => {
                requests++;
                if (requests === 1) return response(completion('', 'tool_calls', writeCall));
                return requests === 2 ? resetBody() : response(completion());
            });
            assert.strictEqual(result.is_error, false);
            assert.strictEqual(requests, 3);
            assert.strictEqual(events.flatMap((event) => event.message?.content || []).filter((part) => part.type === 'tool_use').length, 1);
            fs.unlinkSync(path.join(work, 'answer.txt'));
        });

        for (const exchange of [false, true]) {
            for (const reason of ['length', 'content_filter']) {
                for (const tools of [false, true]) {
                    await check(`${exchange ? 'Exchange' : 'direct'} ${reason} ${tools ? 'tool turn' : 'prose'} is incomplete`, async () => {
                        let requests = 0;
                        const { events, result, saved } = await run(work, async () => {
                            requests++;
                            return response(requests === 1 ? completion('partial answer', reason, tools ? writeCall : undefined) : completion());
                        }, { exchange });
                        assert.strictEqual(result.is_error, true);
                        assert.match(result.result, new RegExp(reason));
                        assert.strictEqual(requests, 1, 'no automatic continuation');
                        assert.strictEqual(result.usage.output_tokens, 7, 'incomplete output still counts');
                        assert.strictEqual(result.receipt_id, undefined, 'no successful-answer attribution');
                        assert.strictEqual(result.resolved_model, undefined);
                        const parts = events.flatMap((event) => event.message?.content || []);
                        assert.ok(parts.some((part) => part.text === 'partial answer'), 'partial prose remains visible');
                        assert.ok(!parts.some((part) => part.type === 'tool_use'));
                        assert.ok(!saved.messages.some((message) => message.tool_calls), 'resume has no unexecuted tool calls');
                        assert.ok(!fs.existsSync(path.join(work, 'answer.txt')), 'incomplete tool call did not write');
                    });
                }
            }
        }

        await check('providers that omit finish_reason keep their existing completed-answer behavior', async () => {
            const body = completion();
            delete body.choices[0].finish_reason;
            const { result } = await run(work, async () => response(body));
            assert.strictEqual(result.is_error, false);
            assert.strictEqual(result.result, 'done');
        });
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
    done();
})().catch((error) => { console.error(error); process.exit(1); });

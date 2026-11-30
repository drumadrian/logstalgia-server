import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

interface PutRecordsCommandLike {
  readonly input: {
    readonly StreamName: string;
    readonly Records: readonly {
      readonly Data: Buffer;
      readonly PartitionKey: string;
    }[];
  };
}

interface ForwarderModule {
  createHandler: (options?: {
    client?: {
      send: (cmd: PutRecordsCommandLike) => Promise<{
        FailedRecordCount?: number;
        Records?: readonly { ErrorCode?: string; SequenceNumber?: string }[];
      }>;
    };
    targetStreamName?: string;
    retryDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    log?: (obj: Record<string, unknown>) => void;
  }) => (event: {
    Records?: readonly {
      kinesis: { data: string; partitionKey: string };
    }[];
  }) => Promise<{ forwarded: number; retried: number; failed: number }>;
}

async function loadForwarder(): Promise<ForwarderModule> {
  const url = pathToFileURL(
    resolve(process.cwd(), 'deploy/aws/lambda-forwarder/index.mjs'),
  ).href;
  return (await import(url)) as ForwarderModule;
}

describe('Lambda CloudFront Kinesis forwarder', () => {
  it('forwards raw CloudFront TSV bytes and partition keys verbatim without re-encoding or wrapping', async () => {
    const { createHandler } = await loadForwarder();
    const sent: PutRecordsCommandLike[] = [];
    const logs: Record<string, unknown>[] = [];

    const rawTsv1 =
      '1796080800.123\t0.015\t200\t8192\tGET\thttps\t/\t400\tMIA3-P1\treq-1\tafterburner.adriandrummond.com\t0.021\tHTTP/2.0\tHit\tTLSv1.3\tHit\ttext/html\tHit\tUS\t0.004\t0.010\t14956\n';
    const rawTsv2 =
      '1796080801.456\t0.009\t304\t0\tGET\thttps\t/styles.css\t320\tIAD55-P2\treq-2\tafterburner.adriandrummond.com\t0.011\tHTTP/2.0\tRefreshHit\tTLSv1.3\tRefreshHit\ttext/css\tRefreshHit\tUS\t0.002\t0.006\t7922\n';

    const handler = createHandler({
      targetStreamName: 'logstalgia',
      log: (obj) => logs.push(obj),
      client: {
        send: (cmd) => {
          sent.push(cmd);
          return Promise.resolve({
            FailedRecordCount: 0,
            Records: cmd.input.Records.map((_, idx) => ({ SequenceNumber: String(idx + 1) })),
          });
        },
      },
    });

    const result = await handler({
      Records: [
        { kinesis: { data: Buffer.from(rawTsv1, 'utf8').toString('base64'), partitionKey: 'pk-a' } },
        { kinesis: { data: Buffer.from(rawTsv2, 'utf8').toString('base64'), partitionKey: 'pk-b' } },
      ],
    });

    assert.deepEqual(result, { forwarded: 2, retried: 0, failed: 0 });
    assert.equal(sent.length, 1);
    const batch = sent[0]?.input;
    assert.ok(batch !== undefined);
    assert.equal(batch.StreamName, 'logstalgia');
    assert.equal(batch.Records.length, 2);
    const [r0, r1] = batch.Records;
    assert.ok(r0 !== undefined && r1 !== undefined);
    assert.equal(r0.PartitionKey, 'pk-a');
    assert.equal(r0.Data.toString('utf8'), rawTsv1);
    assert.equal(r1.PartitionKey, 'pk-b');
    assert.equal(r1.Data.toString('utf8'), rawTsv2);
    assert.equal(logs[0]?.['event'], 'forward_ok');
  });

  it('chunks batches larger than 500 records into compliant PutRecords calls', async () => {
    const { createHandler } = await loadForwarder();
    const batchSizes: number[] = [];

    const handler = createHandler({
      targetStreamName: 'logstalgia',
      log: () => undefined,
      client: {
        send: (cmd) => {
          batchSizes.push(cmd.input.Records.length);
          return Promise.resolve({ FailedRecordCount: 0, Records: [] });
        },
      },
    });

    const records = Array.from({ length: 505 }, (_, i) => ({
      kinesis: {
        data: Buffer.from(`line-${i}\n`, 'utf8').toString('base64'),
        partitionKey: `pk-${i}`,
      },
    }));

    const result = await handler({ Records: records });
    assert.deepEqual(batchSizes, [500, 5]);
    assert.deepEqual(result, { forwarded: 505, retried: 0, failed: 0 });
  });

  it('retries only failed entries once on partial PutRecords failure and throws cleanly if still failing', async () => {
    const { createHandler } = await loadForwarder();
    const calls: number[] = [];
    const sleeps: number[] = [];

    // Case 1: partial failure succeeds on bounded retry
    const retrySucceeds = createHandler({
      targetStreamName: 'logstalgia',
      retryDelayMs: 25,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      log: () => undefined,
      client: {
        send: (cmd) => {
          calls.push(cmd.input.Records.length);
          if (calls.length === 1) {
            return Promise.resolve({
              FailedRecordCount: 1,
              Records: [
                { SequenceNumber: '1' },
                { ErrorCode: 'ProvisionedThroughputExceededException' },
                { SequenceNumber: '3' },
              ],
            });
          }
          const retriedEntry = cmd.input.Records[0];
          assert.ok(retriedEntry !== undefined);
          assert.equal(retriedEntry.PartitionKey, 'pk-2');
          assert.equal(retriedEntry.Data.toString('utf8'), 'row-2');
          return Promise.resolve({ FailedRecordCount: 0, Records: [{ SequenceNumber: '4' }] });
        },
      },
    });

    const okRes = await retrySucceeds({
      Records: [
        { kinesis: { data: Buffer.from('row-1').toString('base64'), partitionKey: 'pk-1' } },
        { kinesis: { data: Buffer.from('row-2').toString('base64'), partitionKey: 'pk-2' } },
        { kinesis: { data: Buffer.from('row-3').toString('base64'), partitionKey: 'pk-3' } },
      ],
    });
    assert.deepEqual(okRes, { forwarded: 3, retried: 1, failed: 0 });
    assert.deepEqual(calls, [3, 1]);
    assert.deepEqual(sleeps, [25]);

    // Case 2: persistent failure throws without logging sensitive payload bytes
    const errLogs: Record<string, unknown>[] = [];
    const retryFails = createHandler({
      targetStreamName: 'logstalgia',
      sleep: () => Promise.resolve(),
      log: (obj) => errLogs.push(obj),
      client: {
        send: () =>
          Promise.resolve({
            FailedRecordCount: 1,
            Records: [{ ErrorCode: 'InternalFailure' }],
          }),
      },
    });

    await assert.rejects(
      () =>
        retryFails({
          Records: [
            {
              kinesis: {
                data: Buffer.from('secret-cookie=abc123').toString('base64'),
                partitionKey: 'pk-err',
              },
            },
          ],
        }),
      /PutRecords failed for 1 record/,
    );
    assert.equal(JSON.stringify(errLogs).includes('secret-cookie'), false);
  });

  it('returns immediately on empty event batches without calling Kinesis', async () => {
    const { createHandler } = await loadForwarder();
    let invoked = 0;
    const handler = createHandler({
      client: {
        send: () => {
          invoked += 1;
          return Promise.resolve({ FailedRecordCount: 0 });
        },
      },
    });
    const res = await handler({ Records: [] });
    assert.deepEqual(res, { forwarded: 0, retried: 0, failed: 0 });
    assert.equal(invoked, 0);
  });
});

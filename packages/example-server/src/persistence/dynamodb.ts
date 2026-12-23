import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  ConnectionIdentityRecord,
  ConnectionRecord,
  ControlRecord,
  ProgramRecord,
  PartnerPersistence,
  PartnerRecord,
  PutOptions,
  RecordType,
} from './port.js';

export interface DynamoPartnerPersistenceOptions {
  client: DynamoDBDocumentClient;
  tableName: string;
  now?: () => number;
}

export class DynamoPartnerPersistence implements PartnerPersistence {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;
  readonly #now: () => number;

  constructor(options: DynamoPartnerPersistenceOptions) {
    if (!options.tableName.trim()) throw new Error('DynamoDB tableName is required');
    this.#client = options.client;
    this.#tableName = options.tableName;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
  }

  async get<T extends PartnerRecord>(connectionId: string, recordType: T['recordType'], id: string): Promise<T | undefined> {
    const result = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { PK: partitionKey(connectionId), SK: sortKey(recordType, id) },
      ConsistentRead: true,
    }));
    const record = result.Item?.record as T | undefined;
    return record && !this.#expired(record) ? record : undefined;
  }

  async list<T extends PartnerRecord>(connectionId: string, recordType: T['recordType']): Promise<T[]> {
    const records: T[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        ConsistentRead: recordType === 'control' || recordType === 'program' || recordType === 'assignment',
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': partitionKey(connectionId), ':prefix': `${recordType}#` },
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }));
      records.push(...(result.Items ?? []).map((item) => item.record as T).filter((record) => !this.#expired(record)));
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return records.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async put(record: PartnerRecord, options: PutOptions = {}): Promise<boolean> {
    try {
      const put = {
        TableName: this.#tableName,
        Item: item(record),
        ...(options.ifAbsent && (record.recordType === 'response' ? {
          ConditionExpression: 'attribute_not_exists(PK) OR expiresAt <= :now',
          ExpressionAttributeValues: { ':now': this.#now() },
        } : { ConditionExpression: 'attribute_not_exists(PK)' })),
        ...(options.ifMatches ? {
          ConditionExpression: '#record = :expected',
          ExpressionAttributeNames: { '#record': 'record' },
          ExpressionAttributeValues: { ':expected': options.ifMatches },
        } : {}),
      };
      if (options.ifProgram) {
        const condition = {
          TableName: this.#tableName,
          Key: { PK: partitionKey(record.connectionId), SK: sortKey('program', options.ifProgram.id) },
          ConditionExpression: '#record.#token = :token',
          ExpressionAttributeNames: { '#record': 'record', '#token': 'token' },
          ExpressionAttributeValues: { ':token': options.ifProgram.token },
        };
        await this.#client.send(new TransactWriteCommand({
          TransactItems: [
            record.recordType === 'control' ? { Update: {
              ...condition,
              UpdateExpression: 'SET #record.controlRevision = if_not_exists(#record.controlRevision, :zero) + :one',
              ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ':zero': 0, ':one': 1 },
            } } : { ConditionCheck: condition },
            { Put: put },
          ],
        }));
      } else {
        await this.#client.send(new PutCommand(put));
      }
      return true;
    } catch (error) {
      if (options.ifProgram && isTransactionConditionalFailure(error)) return false;
      if ((options.ifAbsent || options.ifMatches) && isConditionalFailure(error)) return false;
      throw error;
    }
  }

  async delete(connectionId: string, recordType: RecordType, id: string, ifTargetLfdi?: string): Promise<boolean> {
    try {
      await this.#client.send(new DeleteCommand({
        TableName: this.#tableName,
        Key: { PK: partitionKey(connectionId), SK: sortKey(recordType, id) },
        ...(ifTargetLfdi !== undefined ? {
          ConditionExpression: '#record.targetLfdi = :target',
          ExpressionAttributeNames: { '#record': 'record' },
          ExpressionAttributeValues: { ':target': ifTargetLfdi },
        } : {}),
      }));
      return true;
    } catch (error) {
      if (ifTargetLfdi !== undefined && isConditionalFailure(error)) return false;
      throw error;
    }
  }

  async deleteUnassignedProgram(program: ProgramRecord): Promise<boolean> {
    const PK = partitionKey(program.connectionId);
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          { ConditionCheck: {
            TableName: this.#tableName,
            Key: { PK, SK: sortKey('assignment', program.id) },
            ConditionExpression: 'attribute_not_exists(PK)',
          } },
          { Delete: {
            TableName: this.#tableName,
            Key: { PK, SK: sortKey('program', program.id) },
            ConditionExpression: '#record = :expected',
            ExpressionAttributeNames: { '#record': 'record' },
            ExpressionAttributeValues: { ':expected': program },
          } },
        ],
      }));
      return true;
    } catch (error) {
      if (isTransactionConditionalFailure(error)) return false;
      throw error;
    }
  }

  async deleteProgramControl(control: ControlRecord): Promise<void> {
    try {
      await this.#client.send(new DeleteCommand({
        TableName: this.#tableName,
        Key: { PK: partitionKey(control.connectionId), SK: sortKey('control', control.id) },
        ConditionExpression: control.programToken === undefined
          ? '#record.programId = :id AND attribute_not_exists(#record.programToken)'
          : '#record.programId = :id AND #record.programToken = :token',
        ExpressionAttributeNames: { '#record': 'record' },
        ExpressionAttributeValues: {
          ':id': control.programId,
          ...(control.programToken === undefined ? {} : { ':token': control.programToken }),
        },
      }));
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
  }

  async createConnectionWithIdentity(
    connection: ConnectionRecord,
    identity: ConnectionIdentityRecord,
  ): Promise<boolean> {
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#tableName,
              Item: item(connection),
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          {
            Put: {
              TableName: this.#tableName,
              Item: identityClaim(identity),
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          { Put: { TableName: this.#tableName, Item: item(identity) } },
        ],
      }));
      return true;
    } catch (error) {
      if (isTransactionConditionalFailure(error)) return false;
      throw error;
    }
  }

  async authorizeConnectionIdentity(identity: ConnectionIdentityRecord): Promise<boolean> {
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#tableName,
              Item: identityClaim(identity),
              ConditionExpression: 'attribute_not_exists(PK) OR connectionId = :connectionId',
              ExpressionAttributeValues: { ':connectionId': identity.connectionId },
            },
          },
          { Put: { TableName: this.#tableName, Item: item(identity) } },
        ],
      }));
      return true;
    } catch (error) {
      if (isTransactionConditionalFailure(error)) return false;
      throw error;
    }
  }

  async revokeConnectionIdentity(connectionId: string, aggregatorLfdi: string): Promise<void> {
    await this.#client.send(new TransactWriteCommand({
      TransactItems: [
        {
          Delete: {
            TableName: this.#tableName,
            Key: { PK: partitionKey(connectionId), SK: sortKey('connection-identity', aggregatorLfdi) },
          },
        },
        {
          Delete: {
            TableName: this.#tableName,
            Key: identityClaimKey(aggregatorLfdi),
            ConditionExpression: 'attribute_not_exists(PK) OR connectionId = :connectionId',
            ExpressionAttributeValues: { ':connectionId': connectionId },
          },
        },
      ],
    }));
  }

  async findConnectionByAggregatorLfdi(aggregatorLfdi: string): Promise<ConnectionRecord | undefined> {
    const result = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: identityClaimKey(aggregatorLfdi),
      ConsistentRead: true,
    }));
    const connectionId = result.Item?.connectionId as string | undefined;
    return connectionId ? this.get(connectionId, 'connection', connectionId) : undefined;
  }

  #expired(record: PartnerRecord): boolean {
    return record.expiresAt !== undefined && record.expiresAt <= this.#now();
  }
}

function item(record: PartnerRecord): Record<string, unknown> {
  return {
    PK: partitionKey(record.connectionId),
    SK: sortKey(record.recordType, record.id),
    record,
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
  };
}

function identityClaim(identity: ConnectionIdentityRecord): Record<string, unknown> {
  return { ...identityClaimKey(identity.aggregatorLfdi), connectionId: identity.connectionId };
}

function identityClaimKey(aggregatorLfdi: string): Record<string, string> {
  return { PK: `IDENTITY#${aggregatorLfdi}`, SK: 'CLAIM' };
}

function partitionKey(connectionId: string): string {
  return `CONNECTION#${connectionId}`;
}

function sortKey(recordType: RecordType, id: string): string {
  return `${recordType}#${id}`;
}

function isConditionalFailure(error: unknown): boolean {
  return error instanceof Error && error.name === 'ConditionalCheckFailedException';
}

function isTransactionConditionalFailure(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return false;
  const reasons = (error as Error & { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
  return reasons?.some((reason) => reason.Code === 'ConditionalCheckFailed') ?? false;
}

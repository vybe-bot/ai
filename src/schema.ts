import { jsonSchema, type FlexibleSchema } from "ai";
import { AIRequestError } from "./errors.js";
import type {
  AIExecutableToolDefinition,
  AISchemaInput,
  AIToolDefinition,
} from "./types.js";

export interface StandardSchemaLike<Output = unknown> {
  readonly "~standard": {
    readonly version: number;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: Output; readonly issues?: undefined }
      | { readonly issues: readonly { readonly message: string }[] }
      | Promise<
          | { readonly value: Output; readonly issues?: undefined }
          | { readonly issues: readonly { readonly message: string }[] }
        >;
  };
}

export function isStandardSchema<T = unknown>(
  schema: unknown,
): schema is StandardSchemaLike<T> {
  return (
    typeof schema === "object" &&
    schema !== null &&
    "~standard" in schema &&
    typeof (schema as Record<string, unknown>)["~standard"] === "object" &&
    (schema as Record<string, unknown>)["~standard"] !== null
  );
}

export function toAISDKSchema<T = unknown>(
  schema: AISchemaInput<T>,
): FlexibleSchema<T> {
  if (isStandardSchema<T>(schema)) {
    return schema as unknown as FlexibleSchema<T>;
  }
  return jsonSchema<T>(schema as Record<string, unknown>);
}

export async function validateSchemaValue<T = unknown>(
  schema: AISchemaInput<T>,
  value: unknown,
): Promise<T> {
  if (!isStandardSchema<T>(schema)) {
    return value as T;
  }
  const result = await schema["~standard"].validate(value);
  if (result.issues && result.issues.length > 0) {
    const details = result.issues.map((i) => i.message).join("; ");
    throw new AIRequestError(`Schema validation failed: ${details}`, {
      reason: "bad_request",
      code: "validation_error",
    });
  }
  return (result as { readonly value: T }).value;
}

export type InferAISchema<S> =
  S extends StandardSchemaLike<infer T>
    ? T
    : S extends { readonly _output: infer T }
      ? T
      : Record<string, unknown>;

export function defineTool<
  TSchema extends AISchemaInput<any>,
  TResult = unknown,
>(definition: {
  readonly description?: string;
  readonly schema: TSchema;
  readonly needsApproval?:
    | boolean
    | ((args: InferAISchema<TSchema>) => boolean | Promise<boolean>);
  readonly execute: (
    args: InferAISchema<TSchema>,
  ) => TResult | Promise<TResult>;
}): AIExecutableToolDefinition<InferAISchema<TSchema>, TResult>;
export function defineTool<
  TSchema extends AISchemaInput<any>,
  TResult = unknown,
>(definition: {
  readonly description?: string;
  readonly parameters: TSchema;
  readonly needsApproval?:
    | boolean
    | ((args: InferAISchema<TSchema>) => boolean | Promise<boolean>);
  readonly execute: (
    args: InferAISchema<TSchema>,
  ) => TResult | Promise<TResult>;
}): AIExecutableToolDefinition<InferAISchema<TSchema>, TResult>;
export function defineTool<
  TSchema extends AISchemaInput<any>,
  TResult = unknown,
>(definition: {
  readonly description?: string;
  readonly schema?: TSchema;
  readonly parameters?: TSchema;
  readonly needsApproval?:
    | boolean
    | ((args: InferAISchema<TSchema>) => boolean | Promise<boolean>);
}): AIToolDefinition<InferAISchema<TSchema>, TResult>;
export function defineTool<
  TSchema extends AISchemaInput<any>,
  TResult = unknown,
>(definition: {
  readonly description?: string;
  readonly schema?: TSchema;
  readonly parameters?: TSchema;
  readonly needsApproval?:
    | boolean
    | ((args: InferAISchema<TSchema>) => boolean | Promise<boolean>);
  readonly execute?: (
    args: InferAISchema<TSchema>,
  ) => TResult | Promise<TResult>;
}): AIToolDefinition<InferAISchema<TSchema>, TResult> {
  const resolved = definition.schema ?? definition.parameters;
  if (!resolved) {
    throw new AIRequestError("defineTool requires either `schema` or `parameters`.", {
      reason: "bad_request",
      code: "invalid_tool",
    });
  }
  return {
    description: definition.description,
    schema: resolved,
    parameters: isStandardSchema(resolved)
      ? undefined
      : (resolved as Record<string, unknown>),
    needsApproval: definition.needsApproval,
    execute: definition.execute,
  };
}

/** JSON-значение: тела запросов/ответов и события шлюза типизируются без any/unknown. */
export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;

export type JsonObject = { [key: string]: JsonValue };
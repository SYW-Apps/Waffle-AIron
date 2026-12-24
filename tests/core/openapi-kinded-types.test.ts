import { describe, it, expect } from 'vitest';
import { fromOpenApi, toOpenApiSet } from '../../src/core/openapi.js';
import type { SurfaceSnapshot } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// A kinded value-object (one naming a discriminator) renders as oneOf with one
// object schema per kind of the discriminator's enum, under an OpenAPI
// discriminator mapping each kind to its schema (toOpenApiSet step 6).
// ---------------------------------------------------------------------------

const kindedSnapshot = (): SurfaceSnapshot => ({
  projectName: 'shop',
  origin: 'generated',
  generatedAt: '2026-12-05T00:00:00.000Z',
  interfaces: [{
    id: 'shop-api', name: 'Shop API', audience: 'external', type: 'REST', component: 'shop-portal',
    methods: [{
      name: 'record', description: 'record one event', signature: 'record(event)', returns: 'void',
      params: [{ name: 'event', type: 'shipment_event' }],
      endpoint: { transport: 'HTTP', method: 'POST', path: '/events' },
    }],
  }],
  types: [
    { id: 'event_kind', name: 'EventKind', kind: 'enum', fields: [], values: [{ name: 'picked' }, { name: 'delivered' }] },
    {
      id: 'shipment_event', name: 'ShipmentEvent', kind: 'value-object', discriminator: 'kind',
      fields: [
        { name: 'kind', type: 'event_kind' },
        { name: 'at', type: 'datetime' },
        { name: 'signedBy', type: 'string', when: ['delivered'] },
      ],
    },
  ],
} as unknown as SurfaceSnapshot);

const documentOf = (snapshot: SurfaceSnapshot): any => {
  const specs = toOpenApiSet(snapshot);
  expect(specs).toHaveLength(1);
  return JSON.parse(specs[0].document);
};

describe('toOpenApiSet — a kinded value-object', () => {
  it('renders as oneOf with one schema per kind and an OpenAPI discriminator', () => {
    const schemas = documentOf(kindedSnapshot()).components.schemas;
    expect(schemas.shipment_event.oneOf).toEqual([
      { $ref: '#/components/schemas/shipment_event.picked' },
      { $ref: '#/components/schemas/shipment_event.delivered' },
    ]);
    expect(schemas.shipment_event.discriminator).toEqual({
      propertyName: 'kind',
      mapping: {
        picked: '#/components/schemas/shipment_event.picked',
        delivered: '#/components/schemas/shipment_event.delivered',
      },
    });
  });

  it('gives each kind the shared fields, its own fields and the discriminator fixed to it', () => {
    const schemas = documentOf(kindedSnapshot()).components.schemas;
    const picked = schemas['shipment_event.picked'];
    const delivered = schemas['shipment_event.delivered'];
    expect(Object.keys(picked.properties)).toEqual(['kind', 'at']);
    expect(picked.properties.kind).toEqual({ type: 'string', const: 'picked' });
    expect(picked.required).toEqual(['kind', 'at']);
    expect(Object.keys(delivered.properties)).toEqual(['kind', 'at', 'signedBy']);
    expect(delivered.properties.kind).toEqual({ type: 'string', const: 'delivered' });
  });

  it('keeps every component key within the OpenAPI character set', () => {
    for (const key of Object.keys(documentOf(kindedSnapshot()).components.schemas)) expect(key).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it('is read back as the kinded value-object, its kinds folded in', () => {
    const doc = toOpenApiSet(kindedSnapshot())[0].document;
    const back = fromOpenApi(doc, 'shop');
    const event = back.types.find((t) => t.id === 'shipment_event')!;
    expect(event.kind).toBe('value-object');
    expect(event.discriminator).toBe('kind');
    const kindField = event.fields.find((f) => f.name === 'kind')!;
    const kinds = back.types.find((t) => t.id === kindField.type)!;
    // The discriminator keeps its original enum (same id as exported), and no second enum is minted.
    expect(kindField.type).toBe('event_kind');
    expect(back.types.filter((t) => t.kind === 'enum')).toHaveLength(1);
    expect(kinds.kind).toBe('enum');
    expect(kinds.values?.map((v) => v.name)).toEqual(['picked', 'delivered']);
    expect(event.fields.find((f) => f.name === 'at')).toMatchObject({ type: 'datetime' });
    expect(event.fields.find((f) => f.name === 'at')?.when).toBeUndefined();
    expect(event.fields.find((f) => f.name === 'signedBy')).toMatchObject({ type: 'string', when: ['delivered'] });
    expect(back.types.some((t) => t.id.startsWith('shipment_event.'))).toBe(false);
  });

  it('exports the discriminator enum as a component and names it on the oneOf', () => {
    const schemas = documentOf(kindedSnapshot()).components.schemas;
    expect(schemas.shipment_event['x-wairon-discriminator-enum']).toBe('event_kind');
    expect(schemas.event_kind).toMatchObject({ type: 'string', enum: ['picked', 'delivered'] });
  });

  it('types the discriminator by the enum the extension names, even when another enum has the kinds', () => {
    const doc = JSON.stringify({
      openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {},
      components: { schemas: {
        Other: { type: 'string', enum: ['cat', 'dog'] },
        PetKind: { type: 'string', enum: ['cat', 'dog', 'bird'] },
        Pet: {
          'x-wairon-discriminator-enum': 'PetKind',
          oneOf: [
            { type: 'object', properties: { kind: { const: 'cat' } }, required: ['kind'] },
            { type: 'object', properties: { kind: { const: 'dog' } }, required: ['kind'] },
          ],
          discriminator: { propertyName: 'kind' },
        },
      } },
    });
    const types = fromOpenApi(doc, 'p').types;
    expect(types.find((t) => t.id === 'Pet')!.fields.find((f) => f.name === 'kind')!.type).toBe('PetKind');
    expect(types.filter((t) => t.kind === 'enum')).toHaveLength(2);
  });

  it('reads a discriminated oneOf with inline members and no mapping', () => {
    const doc = JSON.stringify({
      openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {},
      components: { schemas: { Pet: {
        oneOf: [
          { type: 'object', properties: { kind: { const: 'cat' }, lives: { type: 'integer' } }, required: ['kind'] },
          { type: 'object', properties: { kind: { enum: ['dog'] }, bark: { type: 'string' } }, required: ['kind', 'bark'] },
        ],
        discriminator: { propertyName: 'kind' },
      } } },
    });
    const pet = fromOpenApi(doc, 'p').types.find((t) => t.id === 'Pet')!;
    expect(pet.discriminator).toBe('kind');
    expect(pet.fields.find((f) => f.name === 'lives')).toMatchObject({ when: ['cat'], optional: true });
    expect(pet.fields.find((f) => f.name === 'bark')).toMatchObject({ when: ['dog'] });
  });

  it('reuses an enum component the document holds with exactly the kinds, and mints none then', () => {
    const make = (values: string[]) => JSON.stringify({
      openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {},
      components: { schemas: {
        PetKind: { type: 'string', enum: values },
        Pet: {
          oneOf: [
            { type: 'object', properties: { kind: { const: 'cat' } }, required: ['kind'] },
            { type: 'object', properties: { kind: { const: 'dog' } }, required: ['kind'] },
          ],
          discriminator: { propertyName: 'kind' },
        },
      } },
    });
    const reused = fromOpenApi(make(['dog', 'cat']), 'p').types;
    expect(reused.find((t) => t.id === 'Pet')!.fields.find((f) => f.name === 'kind')!.type).toBe('PetKind');
    expect(reused.filter((t) => t.kind === 'enum')).toHaveLength(1);
    const minted = fromOpenApi(make(['dog', 'cat', 'bird']), 'p').types;
    expect(minted.find((t) => t.id === 'Pet')!.fields.find((f) => f.name === 'kind')!.type).toBe('Pet_kind');
    expect(minted.filter((t) => t.kind === 'enum')).toHaveLength(2);
  });

  it('keeps a kind component something else references, and reads a oneOf without a discriminator as before', () => {
    const doc = JSON.stringify({
      openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {},
      components: { schemas: {
        A: { type: 'object', properties: { k: { const: 'a' } }, required: ['k'] },
        B: { type: 'object', properties: { k: { const: 'b' } }, required: ['k'] },
        U: { oneOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }], discriminator: { propertyName: 'k' } },
        Holder: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
      } },
    });
    const ids = fromOpenApi(doc, 'p').types.map((t) => t.id);
    expect(ids).toContain('A');
    expect(ids).not.toContain('B');
    const plainDoc = JSON.stringify({
      openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {},
      components: { schemas: {
        A: { type: 'object', properties: { k: { const: 'a' } } },
        Plain: { oneOf: [{ $ref: '#/components/schemas/A' }] },
      } },
    });
    const plain = fromOpenApi(plainDoc, 'p').types.find((t) => t.id === 'Plain')!;
    expect(plain.discriminator).toBeUndefined();
  });
});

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

  it('is read back without failing (a kinded type is not restored as kinded)', () => {
    const doc = toOpenApiSet(kindedSnapshot())[0].document;
    const back = fromOpenApi(doc, 'shop');
    expect(back.types.some((t) => t.id === 'shipment_event')).toBe(true);
  });
});

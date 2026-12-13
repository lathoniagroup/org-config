import { describe, expect, it } from 'vitest';
import { affected, changedNodes } from '../src/graph.js';
import { load } from './helpers.js';

describe('enterprise dependency graph', () => {
  const c = load();

  it('maps files to systems, and unmapped files to the repository node', () => {
    expect(changedNodes(c, 'robotics', ['machines/vegetation/arm.step'])).toEqual(['robotics.vegetation-machine']);
    expect(changedNodes(c, 'robotics', ['README.md'])).toEqual(['repo:robotics']);
    expect(changedNodes(c, 'parcel-a-01', ['proposal/manifest.json'])).toEqual(['infrastructure.parcels']);
  });

  it('finds every sector a new robotics machine affects', () => {
    const r = affected(c, 'robotics', ['machines/vegetation/controller/main.c']);
    expect(r.ownSector).toBe('robotics');
    // energy load, vegetation, safety; and transitively fire safety and structure through energy.
    expect(r.requiredSectors).toEqual(['assurance', 'botanics', 'energy', 'infrastructure']);
    // Network and cost are only advisory.
    expect(r.advisorySectors).toEqual(['capital', 'systems']);
    const grid = r.impacts.find((i) => i.node === 'energy.grid')!;
    expect(grid.path).toEqual(['robotics.vegetation-machine', 'energy.grid']);
  });

  it('stops at maxDepth', () => {
    const shallow = load();
    shallow.graph.maxDepth = 1;
    const r = affected(shallow, 'robotics', ['machines/vegetation/x']);
    expect(r.impacts.every((i) => i.depth === 1)).toBe(true);
    expect(r.requiredSectors).not.toContain('infrastructure');
  });

  it('does not loop on cycles', () => {
    const r = affected(c, 'constitution', ['policy/abac.yaml']);
    expect(r.requiredSectors).toEqual(['systems']);
  });

  it('keeps the stronger impact when a node is reached twice', () => {
    const r = affected(c, 'botanics', ['irrigation/pumps.yaml']);
    const grid = r.impacts.find((i) => i.node === 'energy.grid');
    expect(grid?.impact).toBe('advisory');
    const twice = affected(c, 'parcel-b-01', ['proposal/x']);
    expect(twice.impacts.find((i) => i.node === 'energy.grid')?.impact).toBe('required');
  });

  it('rejects unknown repositories', () => {
    expect(() => affected(c, 'nope', ['a'])).toThrow(/Unknown repository/);
  });
});

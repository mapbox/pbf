import fs from 'fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from '../resolve.js';

import {PbfReader, PbfWriter} from '../index.js';
import {compile, compileRaw} from '../compile.js';

test('compiles all proto files to proper js and type declarations', () => {
    const files = fs.readdirSync(new URL('fixtures', import.meta.url));

    for (const path of files) {
        if (!path.endsWith('.proto')) continue;
        const proto = resolve(new URL(`fixtures/${path}`, import.meta.url));

        for (const [ext, dts] of [['.js', false], ['.d.ts', true]]) {
            const code = compileRaw(proto, {dev: true, dts});
            const outPath = new URL(`fixtures/${path}`.replace('.proto', ext), import.meta.url);
            if (process.env.UPDATE) fs.writeFileSync(outPath, code);
            assert.equal(code, fs.readFileSync(outPath, 'utf8'), `${path} → ${ext}`);
        }
    }
});

test('compiles vector tile proto', () => {
    const proto = resolve(new URL('fixtures/vector_tile.proto', import.meta.url));
    const tileBuf = fs.readFileSync(new URL('fixtures/12665.vector.pbf', import.meta.url));
    const {readTile, writeTile} = compile(proto);

    const tile = readTile(new PbfReader(tileBuf));
    assert.equal(tile.layers.length, 11);

    const pbf = new PbfWriter();
    writeTile(tile, pbf);
    const buf = pbf.finish();
    assert.equal(buf.length, 124946);
});

test('compiles proto with embedded type reference', () => {
    const proto = resolve(new URL('fixtures/embedded_type.proto', import.meta.url));
    compile(proto);
});

test('compiles packed proto', () => {
    const proto = resolve(new URL('fixtures/packed.proto', import.meta.url));
    const {writeNotPacked, readFalsePacked} = compile(proto);

    const original = {
        types: [0, 1, 0, 1],
        value: [300, 400, 500]
    };
    const pbf = new PbfWriter();
    writeNotPacked(original, pbf);
    const buf = pbf.finish();

    const decompressed = readFalsePacked(new PbfReader(buf));
    assert.equal(buf.length, 17);
    assert.deepEqual(original, decompressed);
});

test('reads packed with unpacked field', () => {
    const proto = resolve(new URL('fixtures/packed.proto', import.meta.url));
    const {writePacked, readFalsePacked} = compile(proto);

    const original = {
        types: [0, 1, 0, 1],
        value: [300, 400, 500]
    };
    const pbf = new PbfWriter();
    writePacked(original, pbf);
    const buf = pbf.finish();

    const decompressed = readFalsePacked(new PbfReader(buf));
    assert.equal(buf.length, 14);
    assert.deepEqual(original, decompressed);
});

test('compiles packed proto3', () => {
    const proto = resolve(new URL('fixtures/packed_proto3.proto', import.meta.url));
    const {readNotPacked, writeNotPacked, writeFalsePacked} = compile(proto);

    const original = {
        types: [0, 1, 0, 1],
        value: [300, 400, 500]
    };
    let pbf = new PbfWriter();
    writeFalsePacked(original, pbf);
    const falsePackedBuf = pbf.finish();

    pbf = new PbfWriter();
    writeNotPacked(original, pbf);
    const notPackedBuf = pbf.finish();

    const decompressed = readNotPacked(new PbfReader(falsePackedBuf));
    assert.deepEqual(original, decompressed);
    assert.equal(notPackedBuf.length, 14);
    assert.ok(falsePackedBuf.length > notPackedBuf.length, 'Did not respect [packed=false]');
});

test('compiles packed with multi-byte tags', () => {
    const proto = resolve(new URL('fixtures/packed_proto3.proto', import.meta.url));
    const {readPacked, writePacked} = compile(proto);

    const original = {
        value: [300, 400, 500]
    };
    const pbf = new PbfWriter();
    writePacked(original, pbf);
    const buf = pbf.finish();

    const decompressed = readPacked(new PbfReader(buf));
    assert.equal(buf.length, 9);
    assert.deepEqual(original, decompressed);
});

test('compiles packed sfixed64', () => {
    const proto = resolve(new URL('fixtures/packed_proto3.proto', import.meta.url));
    const {readPackedFixed, writePackedFixed} = compile(proto);

    const original = {value: [1, -2, 3000000000, -3000000000]};
    const pbf = new PbfWriter();
    writePackedFixed(original, pbf);
    const buf = pbf.finish();

    // length-delimited (wire-type 2) packed form: 1 byte tag + 1 byte length + 4*8 bytes payload
    assert.equal(buf.length, 34);
    assert.deepEqual(readPackedFixed(new PbfReader(buf)), original);
});

test('compiles defaults', () => {
    const proto = resolve(new URL('fixtures/defaults.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    const pbf = new PbfWriter();

    writeEnvelope({}, pbf);

    const buf = pbf.finish();
    const data = readEnvelope(new PbfReader(buf));

    assert.equal(buf.length, 0);
    assert.deepEqual(data, {
        type: 1,
        name: 'test',
        flag: true,
        weight: 1.5,
        id: 1
    });
});

test('compiles inf, nan and non-decimal integer defaults', () => {
    const field = (name, type, tag, def) => ({name, type, tag, options: {default: def}});
    const proto = {syntax: 2, messages: [{name: 'M', fields: [
        field('a', 'double', 1, 'inf'),
        field('b', 'float', 2, '-inf'),
        field('c', 'double', 3, 'nan'),
        field('d', 'int32', 4, '0x10'),
        field('e', 'uint32', 5, '010'),
        field('f', 'int32', 6, '-0x10')
    ]}]};
    const {readM, writeM} = compile(proto);

    const pbf = new PbfWriter();
    writeM({}, pbf);
    assert.deepEqual(readM(new PbfReader(pbf.finish())), {
        a: Infinity, b: -Infinity, c: NaN, d: 16, e: 8, f: -16
    });

    // 0 differs from the NaN default, so it must be written explicitly
    const pbf2 = new PbfWriter();
    writeM({c: 0}, pbf2);
    assert.equal(readM(new PbfReader(pbf2.finish())).c, 0);

    // NaN and -0 differ from a zero default, so they must be written too
    const proto3 = {syntax: 3, messages: [{name: 'N', fields: [
        {name: 'a', type: 'double', tag: 1, options: {}}
    ]}]};
    const {readN, writeN} = compile(proto3);
    for (const value of [NaN, -0, 0]) {
        const pbf3 = new PbfWriter();
        writeN({a: value}, pbf3);
        assert.ok(Object.is(readN(new PbfReader(pbf3.finish())).a, value));
    }
});

test('compiles proto3 ignoring defaults', () => {
    const proto = resolve(new URL('fixtures/defaults_proto3.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    const pbf = new PbfWriter();

    writeEnvelope({}, pbf);

    const buf = pbf.finish();
    const data = readEnvelope(new PbfReader(buf));

    assert.equal(buf.length, 0);

    assert.equal(data.type, 0);
    assert.equal(data.name, '');
    assert.equal(data.flag, false);
    assert.equal(data.weight, 0);
    assert.equal(data.id, 0);
});

test('compiles maps', () => {
    const proto = resolve(new URL('fixtures/map.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);

    const original = {
        kv: {
            a: 'value a',
            b: 'value b'
        },
        kn: {
            a: 1,
            b: 2
        }
    };

    const pbf = new PbfWriter();
    writeEnvelope(original, pbf);
    const buf = pbf.finish();

    const decompressed = readEnvelope(new PbfReader(buf));

    assert.deepEqual(original, decompressed);
});

test('round-trips boolean map keys', () => {
    const proto = {
        syntax: 3,
        messages: [{
            name: 'Envelope',
            enums: [],
            messages: [],
            fields: [{
                name: 'flags',
                type: 'map',
                tag: 1,
                map: {from: 'bool', to: 'bool'},
                oneof: null,
                repeated: false,
                options: {}
            }]
        }]
    };
    const {readEnvelope, writeEnvelope} = compile(proto);

    const original = {flags: {true: true, false: false}};
    const pbf = new PbfWriter();
    writeEnvelope(original, pbf);

    assert.deepEqual(readEnvelope(new PbfReader(pbf.finish())), original);
});

test('merges repeated occurrences of a singular embedded message', () => {
    const field = (name, tag) => ({
        name,
        type: 'int32',
        tag,
        map: null,
        oneof: null,
        repeated: false,
        options: {}
    });
    const proto = {
        syntax: 2,
        messages: [{
            name: 'Child',
            enums: [],
            messages: [],
            fields: [field('a', 1), field('b', 2)]
        }, {
            name: 'Envelope',
            enums: [],
            messages: [],
            fields: [{
                name: 'child',
                type: 'Child',
                tag: 1,
                map: null,
                oneof: null,
                repeated: false,
                options: {}
            }]
        }]
    };
    const {readEnvelope, writeChild} = compile(proto);

    const pbf = new PbfWriter();
    pbf.writeMessage(1, writeChild, {a: 1});
    pbf.writeMessage(1, writeChild, {b: 2});

    assert.deepEqual(readEnvelope(new PbfReader(pbf.finish())), {child: {a: 1, b: 2}});
});

const intField = (name, tag, oneof = null) => ({name, type: 'int32', tag, map: null, oneof, repeated: false, options: {}});

test('does not merge a oneof message after another oneof member was set', () => {
    const proto = {
        syntax: 3,
        messages: [{
            name: 'Child',
            enums: [],
            messages: [],
            fields: [intField('a', 1), intField('b', 2)]
        }, {
            name: 'Envelope',
            enums: [],
            messages: [],
            fields: [{...intField('x', 1, 'kind'), type: 'Child'}, intField('y', 2, 'kind')]
        }]
    };
    const {readEnvelope, writeChild} = compile(proto);

    const pbf = new PbfWriter();
    pbf.writeMessage(1, writeChild, {a: 1});
    pbf.writeVarintField(2, 5);
    pbf.writeMessage(1, writeChild, {b: 2});

    const result = readEnvelope(new PbfReader(pbf.finish()));
    assert.equal(result.kind, 'x');
    assert.deepEqual(result.x, {a: 0, b: 2});
});

test('merges repeated message values within a map entry', () => {
    const proto = {
        syntax: 3,
        messages: [{
            name: 'Child',
            enums: [],
            messages: [],
            fields: [intField('a', 1), intField('b', 2)]
        }, {
            name: 'Envelope',
            enums: [],
            messages: [],
            fields: [{name: 'kv', type: 'map', tag: 1, map: {from: 'string', to: 'Child'}, oneof: null, repeated: false, options: {}}]
        }]
    };
    const {readEnvelope, writeChild} = compile(proto);

    const pbf = new PbfWriter();
    pbf.writeMessage(1, (_, p) => {
        p.writeStringField(1, 'k');
        p.writeMessage(2, writeChild, {a: 1});
        p.writeMessage(2, writeChild, {b: 2});
    });
    pbf.writeMessage(1, (_, p) => {
        p.writeStringField(1, 'k2');
        p.writeMessage(2, writeChild, {a: 3});
    });

    assert.deepEqual(readEnvelope(new PbfReader(pbf.finish())), {kv: {k: {a: 1, b: 2}, k2: {a: 3, b: 0}}});
});

test('does not write undefined or null values', () => {
    const proto = resolve(new URL('fixtures/embedded_type.proto', import.meta.url));
    const {writeEmbeddedType} = compile(proto);
    const pbf = new PbfWriter();

    writeEmbeddedType({}, pbf);

    writeEmbeddedType({
        'sub_field': null
    }, pbf);

    writeEmbeddedType({
        value: null
    });
});

test('handles all implicit default values', () => {
    const proto = resolve(new URL('fixtures/defaults_implicit.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    const pbf = new PbfWriter();

    writeEnvelope({}, pbf);
    const buf = pbf.finish();
    const data = readEnvelope(new PbfReader(buf));

    assert.equal(buf.length, 0);

    assert.equal(data.type, 0);
    assert.equal(data.name, '');
    assert.equal(data.flag, false);
    assert.equal(data.weight, 0);
    assert.equal(data.id, 0);
    assert.deepEqual(data.tags, []);
    assert.deepEqual(data.numbers, []);
    assert.equal(data.bytes, undefined);
    assert.equal(data.custom, undefined);
    assert.deepEqual(data.types, []);
});

test('sets oneof field name', () => {
    const proto = resolve(new URL('fixtures/oneof.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    let pbf = new PbfWriter();

    writeEnvelope({}, pbf);
    let data = readEnvelope(new PbfReader(pbf.finish()));

    assert.equal(data.value, undefined);
    assert.equal(data.id, 0);

    pbf = new PbfWriter();
    writeEnvelope({
        float: 1.5
    }, pbf);
    data = readEnvelope(new PbfReader(pbf.finish()));

    assert.equal(data.value, 'float');
    assert.equal(data[data.value], 1.5);

    pbf = new PbfWriter();
    writeEnvelope({
        float: 0
    }, pbf);
    data = readEnvelope(new PbfReader(pbf.finish()));

    assert.equal(data.value, 'float');
    assert.equal(data[data.value], 0);
});

test('handles jstype=JS_STRING', () => {
    const proto = resolve(new URL('fixtures/type_string.proto', import.meta.url));
    const {readTypeString, writeTypeString, readTypeNotString} = compile(proto);
    const pbf = new PbfWriter();

    writeTypeString({
        int: '-5',
        long: '10000',
        boolVal: true,
        float: '12',
    }, pbf);

    const buf = pbf.finish();
    let data = readTypeString(new PbfReader(buf));

    assert.equal(data.int, '-5');
    assert.equal(data.long, '10000');
    assert.equal(data.boolVal, true);
    assert.equal(data.float, '12');
    assert.equal(data.default_implicit, '0');
    assert.equal(data.default_explicit, '42');

    data = readTypeNotString(new PbfReader(buf));
    assert.equal(data.int, -5);
    assert.equal(data.long, 10000);
    assert.equal(data.boolVal, true);
    assert.equal(data.float, 12);
});

test('handles negative varint', () => {
    const proto = resolve(new URL('fixtures/varint.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    const pbf = new PbfWriter();

    writeEnvelope({
        int: -5,
        long: -10
    }, pbf);

    const buf = pbf.finish();
    const data = readEnvelope(new PbfReader(buf));

    assert.equal(data.int, -5);
    assert.equal(data.long, -10);
});

test('handles unsigned varint', () => {
    const proto = resolve(new URL('fixtures/varint.proto', import.meta.url));
    const {readEnvelope, writeEnvelope} = compile(proto);
    const pbf = new PbfWriter();

    writeEnvelope({
        uint: Math.pow(2, 31),
        ulong: Math.pow(2, 63)
    }, pbf);

    const buf = pbf.finish();
    const data = readEnvelope(new PbfReader(buf));

    assert.equal(data.uint, Math.pow(2, 31));
    assert.equal(data.ulong, Math.pow(2, 63));
});

test('rejects proto schemas with invalid identifiers', () => {
    const malicious = 'x"]; globalThis.__pbfPwned = true; ({["y';

    const protoWithBadMessage = {
        syntax: 3,
        package: null,
        imports: [],
        enums: [],
        messages: [{
            name: malicious,
            enums: [],
            messages: [],
            extensions: null,
            fields: []
        }]
    };
    assert.throws(() => compile(protoWithBadMessage), /Invalid protobuf identifier/);

    const protoWithBadField = {
        syntax: 3,
        package: null,
        imports: [],
        enums: [],
        messages: [{
            name: 'Foo',
            enums: [],
            messages: [],
            extensions: null,
            fields: [{
                name: malicious,
                type: 'string',
                tag: 1,
                map: null,
                oneof: null,
                required: false,
                repeated: false,
                options: {}
            }]
        }]
    };
    assert.throws(() => compile(protoWithBadField), /Invalid protobuf identifier/);

    const protoWithBadOneof = {
        syntax: 3,
        package: null,
        imports: [],
        enums: [],
        messages: [{
            name: 'Foo',
            enums: [],
            messages: [],
            extensions: null,
            fields: [{
                name: 'a',
                type: 'string',
                tag: 1,
                map: null,
                oneof: malicious,
                required: false,
                repeated: false,
                options: {}
            }]
        }]
    };
    assert.throws(() => compile(protoWithBadOneof), /Invalid protobuf identifier/);

    const protoWithBadEnumValue = {
        syntax: 3,
        package: null,
        imports: [],
        enums: [{
            name: 'E',
            values: {[malicious]: {value: 0, options: {}}}
        }],
        messages: [],
        extensions: null
    };
    assert.throws(() => compileRaw(protoWithBadEnumValue), /Invalid protobuf identifier/);

    assert.equal(globalThis.__pbfPwned, undefined);
});

test('rejects proto schemas with invalid field tags', () => {
    const makeProto = tag => ({
        syntax: 3,
        package: null,
        imports: [],
        enums: [],
        messages: [{
            name: 'Foo',
            enums: [],
            messages: [],
            extensions: null,
            fields: [{
                name: 'a',
                type: 'string',
                tag,
                map: null,
                oneof: null,
                required: false,
                repeated: false,
                options: {}
            }]
        }]
    });

    // code injection via a string tag interpolated into the generated source
    assert.throws(() => compile(makeProto('(globalThis.__pbfTagPwned = true, 1)')), /Invalid protobuf field tag/);
    assert.equal(globalThis.__pbfTagPwned, undefined);

    // out-of-range and non-integer tags
    assert.throws(() => compile(makeProto(0)), /Invalid protobuf field tag/);
    assert.throws(() => compile(makeProto(-1)), /Invalid protobuf field tag/);
    assert.throws(() => compile(makeProto(1.5)), /Invalid protobuf field tag/);
    assert.throws(() => compile(makeProto(0x20000000)), /Invalid protobuf field tag/);

    // valid numeric and numeric-string tags (the .proto text parser emits strings) still compile
    assert.doesNotThrow(() => compile(makeProto(1)));
    assert.doesNotThrow(() => compile(makeProto('2')));
});

test('resolves imports against include paths, reading each file once', () => {
    const file = new URL('fixtures/include/foo/models/v1/test.proto', import.meta.url);
    const proto = resolve(file, {paths: [new URL('fixtures/include', import.meta.url)]});
    assert.deepEqual(proto.messages.map(m => m.name), ['Test', 'Common', 'Item']);

    const {readTest, writeTest} = compile(proto);
    const pbf = new PbfWriter();
    writeTest({common: {id: 1}, items: [{common: {id: 2}}]}, pbf);
    assert.deepEqual(readTest(new PbfReader(pbf.finish())), {common: {id: 1}, items: [{common: {id: 2}}]});
});

test('throws on imports missing from include paths', () => {
    const file = new URL('fixtures/include/foo/models/v1/test.proto', import.meta.url);
    assert.throws(() => resolve(file, {paths: []}), /Import "foo\/models\/v1\/common.proto" in .*test.proto not found/);
});

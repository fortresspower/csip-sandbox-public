import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDERCurve, parseDERCurveList, parseDERProgramList } from '../src/xml.js';

const NS = 'xmlns="urn:ieee:std:2030.5:ns"';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

/** Content of a volt-var curve that uses every element the single-curve reader keeps. */
const FULL = '<mRID>C0FFEE01</mRID><description>volt-var</description><version>1</version>'
  + '<autonomousVRefEnable>true</autonomousVRefEnable><autonomousVRefTimeConstant>300</autonomousVRefTimeConstant>'
  + '<creationTime>1700000000</creationTime>'
  + '<CurveData><excitation>false</excitation><xvalue>92</xvalue><yvalue>44</yvalue></CurveData>'
  + '<CurveData><xvalue>97</xvalue><yvalue>0</yvalue></CurveData>'
  + '<CurveData><xvalue>103</xvalue><yvalue>0</yvalue></CurveData>'
  + '<CurveData><xvalue>108</xvalue><yvalue>-44</yvalue></CurveData>'
  + '<curveType>11</curveType><openLoopTms>500</openLoopTms><rampDecTms>600</rampDecTms><vRef>10000</vRef>'
  + '<xMultiplier>0</xMultiplier><yMultiplier>-1</yMultiplier><yRefType>3</yRefType>';

/** Content of a volt-watt curve with only the mandatory elements. */
const MINIMAL = '<mRID>C0FFEE02</mRID><creationTime>1700000100</creationTime>'
  + '<CurveData><xvalue>106</xvalue><yvalue>100</yvalue></CurveData>'
  + '<curveType>12</curveType><xMultiplier>0</xMultiplier><yMultiplier>0</yMultiplier><yRefType>2</yRefType>';

const single = (content: string, attributes = ''): string => `<DERCurve ${NS}${attributes}>${content}</DERCurve>`;
const item = (content: string, attributes = ''): string => `<DERCurve${attributes}>${content}</DERCurve>`;
const list = (content: string, attributes: string): string => `<DERCurveList ${NS}${attributes}>${content}</DERCurveList>`;

describe('parseDERCurveList', () => {
  it('reads an empty list', () => {
    expect(parseDERCurveList(`<DERCurveList ${NS} all="0" results="0"/>`)).toStrictEqual({ all: 0, results: 0, items: [] });
    expect(parseDERCurveList(list('', ' href="/derp/1/dc" all="0" results="0"'))).toStrictEqual({ all: 0, results: 0, items: [] });
  });

  it('reads one page and each curve exactly as the single-curve reader does', () => {
    const page = parseDERCurveList(list(
      item(FULL, ' href="/derp/1/dc/1"') + item(MINIMAL, ' href="/derp/1/dc/2"'),
      ' href="/derp/1/dc" all="2" results="2"',
    ));
    expect(page).toStrictEqual({
      all: 2,
      results: 2,
      items: [
        {
          href: '/derp/1/dc/1', mRID: 'C0FFEE01', creationTime: 1_700_000_000,
          autonomousVRefEnable: true, autonomousVRefTimeConstant: 300, openLoopTms: 500,
          CurveData: [{ xvalue: 92, yvalue: 44 }, { xvalue: 97, yvalue: 0 }, { xvalue: 103, yvalue: 0 }, { xvalue: 108, yvalue: -44 }],
          curveType: 11, xMultiplier: 0, yMultiplier: -1, yRefType: 3,
        },
        {
          href: '/derp/1/dc/2', mRID: 'C0FFEE02', creationTime: 1_700_000_100,
          autonomousVRefEnable: undefined, autonomousVRefTimeConstant: undefined, openLoopTms: undefined,
          CurveData: [{ xvalue: 106, yvalue: 100 }],
          curveType: 12, xMultiplier: 0, yMultiplier: 0, yRefType: 2,
        },
      ],
    });
    expect(page.items[0]).toStrictEqual(parseDERCurve(single(FULL, ' href="/derp/1/dc/1"')));
    expect(page.items[1]).toStrictEqual(parseDERCurve(single(MINIMAL, ' href="/derp/1/dc/2"')));
    // A curve without an address is also read alike.
    expect(parseDERCurveList(list(item(MINIMAL), ' all="1" results="1"')).items[0]).toStrictEqual(parseDERCurve(single(MINIMAL)));
  });

  it('keeps the page metadata of a longer list', () => {
    const page = parseDERCurveList(list(
      `<Link rel="next" href="/derp/1/dc?s=1&amp;l=1"/>${item(MINIMAL)}`,
      ' all="3" results="1"',
    ));
    expect(page).toMatchObject({ all: 3, results: 1, nextHref: '/derp/1/dc?s=1&l=1' });
    expect(page.items).toHaveLength(1);
  });

  it('reports pollRate only when the list carries one', () => {
    const withRate = parseDERCurveList(list(item(MINIMAL), ' all="1" results="1" pollRate="300"'));
    expect(withRate.pollRate).toBe(300);
    const withoutRate = parseDERCurveList(list(item(MINIMAL), ' all="1" results="1"'));
    expect('pollRate' in withoutRate).toBe(false);
    expect({ ...withRate, pollRate: undefined }).toEqual(withoutRate);
  });

  it('refuses a wrong root element', () => {
    expect(() => parseDERCurveList(`<DERProgramList ${NS} all="0" results="0"/>`)).toThrow('DERCurveList is required');
    expect(() => parseDERCurveList(single(MINIMAL))).toThrow('DERCurveList is required');
    expect(() => parseDERCurveList(`<DERCurveList xmlns="urn:example:other" all="0" results="0"/>`))
      .toThrow('DERCurveList must use the IEEE 2030.5 XML namespace');
    expect(() => parseDERCurveList(`<DERCurveList all="0" results="0"/>`))
      .toThrow('DERCurveList must use the IEEE 2030.5 XML namespace');
  });

  it.each([
    ['no mRID', MINIMAL.replace('<mRID>C0FFEE02</mRID>', '')],
    ['no creationTime', MINIMAL.replace('<creationTime>1700000100</creationTime>', '')],
    ['no CurveData', MINIMAL.replace(/<CurveData>.*<\/CurveData>/, '')],
    ['eleven CurveData points', MINIMAL.replace(/<CurveData>.*<\/CurveData>/, '<CurveData><xvalue>1</xvalue><yvalue>1</yvalue></CurveData>'.repeat(11))],
    ['a point without yvalue', MINIMAL.replace('<yvalue>100</yvalue>', '')],
    ['a point that is not a number', MINIMAL.replace('<xvalue>106</xvalue>', '<xvalue>high</xvalue>')],
    ['no curveType', MINIMAL.replace('<curveType>12</curveType>', '')],
    ['no xMultiplier', MINIMAL.replace('<xMultiplier>0</xMultiplier>', '')],
    ['no yMultiplier', MINIMAL.replace('<yMultiplier>0</yMultiplier>', '')],
    ['no yRefType', MINIMAL.replace('<yRefType>2</yRefType>', '')],
    ['a repeated mRID element', `<mRID>C0FFEE03</mRID>${MINIMAL}`],
    ['a wrong boolean', `${MINIMAL}<autonomousVRefEnable>maybe</autonomousVRefEnable>`],
  ])('refuses the page for a curve with %s as the single-curve reader refuses that curve', (_name, wrong) => {
    let refusal = '';
    try {
      parseDERCurve(single(wrong));
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).not.toBe('');
    const page = list(item(FULL) + item(wrong), ' all="2" results="2"');
    expect(() => parseDERCurveList(page)).toThrow(new Error(refusal));
  });

  it('skips foreign elements as the other list readers do', () => {
    const foreign = '<ext:Note xmlns:ext="urn:example:ext">kept out</ext:Note><Unknown><mRID>FF</mRID></Unknown>'
      + `<ext:DERCurve xmlns:ext="urn:example:ext">${MINIMAL}</ext:DERCurve>`;
    const plain = parseDERCurveList(list(item(FULL) + item(MINIMAL), ' all="2" results="2"'));
    expect(parseDERCurveList(list(
      `${foreign}${item(`${FULL}<Unknown>1</Unknown>`)}${foreign}${item(`<ext:Note xmlns:ext="urn:example:ext"/>${MINIMAL}`)}`,
      ' all="2" results="2"',
    ))).toStrictEqual(plain);

    const program = '<DERProgram><mRID>P1</mRID><primacy>1</primacy></DERProgram>';
    expect(parseDERProgramList(`<DERProgramList ${NS} all="1" results="1">${foreign}${program}</DERProgramList>`))
      .toStrictEqual(parseDERProgramList(`<DERProgramList ${NS} all="1" results="1">${program}</DERProgramList>`));
  });

  it('applies the document size limit of the other readers', () => {
    const page = list(item(MINIMAL), ' all="1" results="1"');
    expect(() => parseDERCurveList(page, { maxBytes: 64 })).toThrow('XML document exceeds size limit of 64 bytes');
    expect(parseDERCurveList(page, { maxBytes: 4_096 }).items).toHaveLength(1);
  });
});

describe('parseDERProgramList and DERCurveListLink', () => {
  const programs = (content: string, attributes = ' all="1" results="1"'): string =>
    `<DERProgramList ${NS}${attributes}>${content}</DERProgramList>`;
  /** Every element a DERProgram may carry besides the curve list link. */
  const before = '<mRID>P1</mRID><description>one</description><version>1</version>'
    + '<ActiveDERControlListLink href="/derp/1/actderc"/><DefaultDERControlLink href="/derp/1/dderc"/>'
    + '<DERControlListLink all="2" href="/derp/1/derc"/>';
  const after = '<primacy>3</primacy>';

  it('keeps the address of the curve list', () => {
    const parsed = parseDERProgramList(programs(
      `<DERProgram href="/derp/1">${before}<DERCurveListLink all="4" href="/derp/1/dc"/>${after}</DERProgram>`
      + '<DERProgram href="/derp/2"><mRID>P2</mRID><DERCurveListLink href="/derp/2/dc"/><primacy>4</primacy></DERProgram>',
      ' all="2" results="2" pollRate="300"',
    ));
    expect(parsed).toStrictEqual({
      all: 2,
      results: 2,
      pollRate: 300,
      items: [
        {
          href: '/derp/1', mRID: 'P1', primacy: 3,
          DefaultDERControlLink: '/derp/1/dderc', DERControlListLink: '/derp/1/derc', DERCurveListLink: '/derp/1/dc',
        },
        { href: '/derp/2', mRID: 'P2', primacy: 4, DERCurveListLink: '/derp/2/dc' },
      ],
    });
  });

  it('has no curve list field for a program without the link', () => {
    const parsed = parseDERProgramList(programs(`<DERProgram href="/derp/1">${before}${after}</DERProgram>`));
    expect(parsed.items[0]).toStrictEqual({
      href: '/derp/1', mRID: 'P1', primacy: 3, DefaultDERControlLink: '/derp/1/dderc', DERControlListLink: '/derp/1/derc',
    });
    expect('DERCurveListLink' in parsed.items[0]).toBe(false);
  });

  it('reads every other field as before', () => {
    // The whole object this reader gave for the existing fixture before it knew the link.
    expect(parseDERProgramList(fixture('der-program-list.xml'))).toStrictEqual({
      all: 1,
      results: 1,
      items: [{
        href: '/programs/blue-fleet/dispatch',
        mRID: 'PROGRAM-BLUE',
        primacy: 2,
        DERControlListLink: '/controls/program-blue',
      }],
    });

    const attributes = ' all="3" results="1" pollRate="45"';
    const next = '<Link rel="next" href="/derp?s=1"/>';
    const without = parseDERProgramList(programs(`${next}<DERProgram href="/derp/1" subscribable="1">${before}${after}</DERProgram>`, attributes));
    const withLink = parseDERProgramList(programs(
      `${next}<DERProgram href="/derp/1" subscribable="1">${before}<DERCurveListLink href="/derp/1/dc"/>${after}</DERProgram>`,
      attributes,
    ));
    const { DERCurveListLink, ...rest } = withLink.items[0];
    expect(DERCurveListLink).toBe('/derp/1/dc');
    expect({ ...withLink, items: [rest] }).toStrictEqual(without);
    expect(Object.keys(withLink.items[0])).toEqual([...Object.keys(without.items[0]), 'DERCurveListLink']);
  });

  it.each([
    ['without an address', '<DERCurveListLink/>'],
    ['with an empty address', '<DERCurveListLink href=""/>'],
    ['given twice', '<DERCurveListLink href="/derp/1/dc"/><DERCurveListLink href="/derp/9/dc"/>'],
    ['only plain text', '<DERCurveListLink>/derp/1/dc</DERCurveListLink>'],
  ])('still reads a program whose curve list link is %s, and leaves the link out', (_name, link) => {
    const parsed = parseDERProgramList(programs(`<DERProgram href="/derp/1">${before}${link}${after}</DERProgram>`));
    expect(parsed).toStrictEqual(parseDERProgramList(programs(`<DERProgram href="/derp/1">${before}${after}</DERProgram>`)));
  });
});

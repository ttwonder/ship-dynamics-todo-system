import { matchesBriefRegion } from '../fleetBriefRegions';

export interface Port { name:string; zh:string; country:string; area:string }
export const clean = (s = '') => s.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase()
  .replace(/[^\p{L}\d]+/gu,' ').trim();

// Positive aliases only. A country, a stretch of water or a list of options isn't a port.
const countries: [string,string,string][] = [
  ['台灣','東亞','TAIWAN|TW|TWN|台灣|臺灣'],['香港','東亞','HK|HKG'],['中國大陸','東亞','CHINA|CN|CHN|PRC|中國'],
  ['日本','東亞','JAPAN|JP|JPN'],['韓國','東亞','SOUTH KOREA|KOREA|KR|KOR'],
  ['新加坡','東南亞','SG'],['越南','東南亞','VIETNAM|VIET NAM|VIET|VN|VNM'],['印尼','東南亞','INDONESIA|ID|IDN'],
  ['馬來西亞','東南亞','MALAYSIA|MY|MYS'],['泰國','東南亞','THAILAND|TH|THA'],['菲律賓','東南亞','PHILIPPINES|PH|PHL'],
  ['印度','南亞','INDIA|IN|IND'],['巴基斯坦','南亞','PAKISTAN|PK'],['孟加拉','南亞','BANGLADESH|BD'],['斯里蘭卡','南亞','SRI LANKA|LK'],
  ['阿曼','波斯灣組','OMAN|OM|OMN'],['阿聯酋','中東','UAE|AE|UNITED ARAB EMIRATES'],['沙烏地阿拉伯','中東','SAUDI ARABIA|KSA|SA'],
  ['卡達','波斯灣組','QATAR|QA'],['科威特','波斯灣組','KUWAIT|KW'],['伊拉克','中東','IRAQ|IQ'],['伊朗','中東','IRAN|IR'],
  ['澳洲','大洋洲','AUSTRALIA|AUS|AU'],['紐西蘭','大洋洲','NEW ZEALAND|NZ'],
  ['巴西','南美洲','BRAZIL|BRASIL|BR|BRA'],['智利','南美洲','CHILE|CL'],['阿根廷','南美洲','ARGENTINA|AR'],
  ['多哥','非洲','TOGO|TG'],['南非','非洲','SOUTH AFRICA|ZA|ZAF'],['埃及','非洲','EGYPT|EG'],['莫三比克','非洲','MOZAMBIQUE|MZ'],
  ['美國','北美洲','USA|US|UNITED STATES'],['加拿大','北美洲','CANADA|CA'],['墨西哥','北美洲','MEXICO|MX'],
  ['荷蘭','歐洲','NETHERLANDS|NL'],['比利時','歐洲','BELGIUM|BE'],['德國','歐洲','GERMANY|DE'],['英國','歐洲','UK|GB'],
  ['法國','歐洲','FRANCE|FR'],['西班牙','歐洲','SPAIN|ES'],['義大利','歐洲','ITALY|IT'],
];
const ports = [
  ['SINGAPORE','新加坡','新加坡','SGP','SPORE'],['HONG KONG','香港','香港','HONGKONG'],['MAILIAO','麥寮','台灣','MAI LIAO','TWMLI','TW MLI'],
  ['KAOHSIUNG','高雄','台灣','KAO HSIUNG'],['TAICHUNG','台中','台灣','臺中','TWTXG','TW TXG'],['KEELUNG','基隆','台灣'],['TAIPEI','台北','台灣','臺北'],
  ['JINGTANG','京唐港','中國大陸','JING TANG','京唐'],['YANTAI','煙台','中國大陸','烟台','煙臺'],['QINGDAO','青島','中國大陸','青岛'],
  ['NINGBO','寧波','中國大陸','宁波','CNNBG','CN NBG','CNNGB','CN NGB'],['SHANGHAI','上海','中國大陸'],['ZHOUSHAN','舟山','中國大陸'],['TIANJIN','天津','中國大陸','TIAN JIN'],
  ['JIAXING','嘉興','中國大陸','嘉兴','JIA XING'],['LANSHAN','嵐山','中國大陸','岚山','LAN SHAN'],['LONGKOU','龍口','中國大陸','龙口'],
  ['HAIPHONG','海防','越南','HAI PHONG'],['YEOSU','麗水','韓國','YOSU'],['LOME','洛梅','多哥'],
  ['BUSAN','釜山','韓國','PUSAN'],['ULSAN','蔚山','韓國'],['YOKOHAMA','橫濱','日本'],['TOKYO','東京','日本'],
  ['HAY POINT','海波因特','澳洲','HAYPOINT'],['SON DUONG','山陽','越南','SONDUONG'],['ITAGUAÍ','伊塔瓜伊','巴西'],
  ['VADINAR','瓦迪納爾','印度'],['MUMBAI','孟買','印度','BOMBAY'],['KANDLA','坎德拉','印度'],['SIKKA','錫卡','印度'],
  ['MINA AL FAHAL','法赫勒','阿曼'],['DUQM','杜庫姆','阿曼'],['SOHAR','蘇哈爾','阿曼'],['FUJAIRAH','富加拉','阿聯酋'],
  ['DURBAN','德班','南非'],['PORT ELIZABETH','伊麗莎白港','南非','GQEBERHA'],['ROTTERDAM','鹿特丹','荷蘭'],
];
const lookup = new Map(ports.flatMap(([name,zh,country,...aliases]) => [name,zh,...aliases].map(a=>[clean(a),{name,zh,country}] as const)));
export const portAlias=(term:string)=>lookup.get(term)?.name;
const countryCodes = new Map(countries.flatMap(([name,,codes])=>codes.split('|').map(c=>[c,name] as const)));
const seaName = /\b(?:SEA|OCEAN|GULF|STRAITS?|WATERS|BIGHT|BAY OF|GREAT BARRIER REEF)\b|海域|海峽|海峡|印度洋|太平洋|大西洋|海上|東海|东海|渤海|黃海|黄海|南海|紅海|红海|地中海|黑海/;
const uncertain = /\b(?:BOUND|EN ROUTE|UNDERWAY|SAILING|APPROACHING|OFFSHORE|OFF|VIA|TRANSIT|HEADING|PROCEEDING|TO|DEPARTED|OR|AND|TBC|TBD|TBN|TBA|ORDERS?)\b|航行|前往|開往|开往|途中|外海|離港|离港|待定|未定/;
const generic = /^(?:PORT|IN PORT|AT PORT|ANCHOR|ANCHORAGE|BERTH|JETTY|TERMINAL|DOCK|UNKNOWN|N A|NIL|錨地|锚地|港內|碼頭|拋錨|停泊|\d+)$/;
function knownNames(value:string) {
  const tokens=value.split(' ');
  const hits = new Map<string,{name:string;zh:string;country:string}>();
  for(let i=0;i<tokens.length;i++) for(let n=1;n<=Math.min(3,tokens.length-i);n++) {
    const key=tokens.slice(i,i+n).join(' ');
    const p=lookup.get(key) || lookup.get(key.replace(/港$/,''));
    if (p) hits.set(p.name,p);
  }
  return hits;
}
// Only coarse positions qualify for inference. Never turn a named mismatch,
// a route or a list of alternatives into a generic stretch of water.
export function areaOnly(raw='') {
  const value=clean(raw);
  return !/[/／;；|或]/.test(raw) && !uncertain.test(value) && seaName.test(value) && !knownNames(value).size;
}
export function areaConflict(raw:string|undefined,port:Port) {
  if(port.area==='未分類') return false;
  const area=clean(raw);
  if(/東海|东海|渤海|黃海|黄海|台灣海峽|台湾海峡|\b(EAST CHINA SEA|BOHAI SEA|YELLOW SEA|TAIWAN STRAITS?)\b/.test(area)) return port.area!=='東亞';
  if(/印度洋|\bIND(?:IAN)? OCEAN\b/.test(area)) return ['東亞','歐洲','北美洲','南美洲'].includes(port.area);
  return false;
}

export function identify(raw = ''): Port | null {
  const parts = raw.trim().split(/[/／;；|或]/).map(clean).filter(Boolean);
  if (!parts.length || parts.slice(1).some(part=>!countryCodes.has(part))) return null;
  let value = parts[0];
  if (uncertain.test(value) || seaName.test(value) || /\b(PASSAGE|CANAL|CHANNEL)\b/.test(value) || knownNames(value).size>1) return null;
  const words = value.split(' ');
  let country = countryCodes.get(parts[1]) || '';
  for (const size of [2,1]) {
    const code = words.slice(-size).join(' ');
    if (words.length > size && countryCodes.has(code)) {
      country = countryCodes.get(code)!; value=words.slice(0,-size).join(' ');break;
    }
  }
  if (value.startsWith('INDIA ') || value.startsWith('IND ')) { country='印度'; value=value.replace(/^IND(?:IA)? /,''); }
  value=value.replace(/^(?:AT |PORT OF )/,'').replace(/(?: ANCHORAGE| ACHORAGE| ANCH| BERTH| JETTY| TERMINAL| DOCK| 錨地| 錨泊)(?: |$).*/,'').replace(/錨地|锚地|碼頭|码头|港內|港内/g,'').trim();
  if (!value || generic.test(value) || countryCodes.has(value)) return null;
  const hits=knownNames(value);
  const {name,zh,country:known}=hits.values().next().value || {name:value,zh:'',country:''};
  if (known && country && country!==known && !(known==='香港'&&country==='中國大陸')) return null;
  country = known || country || (matchesBriefRegion('澳洲',value)?'澳洲':matchesBriefRegion('中國',value)?'中國大陸':'未分類');
  const area = matchesBriefRegion('波斯灣',raw) ? '波斯灣組' : countries.find(([c])=>c===country)?.[1] || '未分類';
  return {name,zh,country,area};
}
export function samePort(a:Port|null,b:Port|null) {
  return !!a && !!b && a.name===b.name && (a.country===b.country || [a.country,b.country].includes('未分類'));
}
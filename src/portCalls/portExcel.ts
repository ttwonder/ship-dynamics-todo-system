import { levelNames, type PortCall } from './portHistory';
export async function workbook(rows:PortCall[],names:Map<string,string>,asOf:Date){
  const excel=await import('exceljs');
  const Book=excel.Workbook || excel.default.Workbook;
  const book=new Book();
  const sheet=book.addWorksheet('到港歷史',{views:[{state:'frozen',ySplit:1,xSplit:2}]});
  sheet.addRow(['證據','船舶','日期依據（非實到離）','起日 LT','迄日 LT','有船報日 LT','航次','港口','區域','國家／地區','時區','作業','貨物／貨量（填報）','抵吃水 A/F','離吃水 A/F','判讀依據','提示','船報版本','查詢核對時間 UTC','港名相符日 LT','依行程推定日 LT','後續佐證版本','船報位置（原填）','行程港（原填）']);
  for(const x of rows) sheet.addRow([x.level+' '+levelNames[x.level],names.get(x.vesselId),
    x.plan?'計畫 ETA 至 ETD':`船報（${x.basis}）`,x.start,x.end,x.dates.join('、'),x.voy,x.port.name,x.port.area,x.port.country,x.zone,
    x.activity,x.cargo,x.din,x.dout,x.reason,x.warnings.join('；'),x.evidence.map(p=>'v'+p.version.revision).join('、'),asOf.toISOString(),
    x.directDates.join('、'),x.inferredDates.join('、'),x.transition?'v'+x.transition.revision:'',
    [...new Set(x.evidence.map(p=>p.state.position || '—'))].join('；'),
    [...new Set(x.evidence.map(p=>p.leg.port || '—'))].join('；')]);
  [15,30,24,14,14,24,14,22,15,16,13,28,46,18,18,46,40,24,30,25,25,16,44,44].forEach((width,i)=>{sheet.getColumn(i+1).width=width;});
  sheet.getRow(1).eachCell(cell=>{cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF384676'}};cell.font={bold:true,color:{argb:'FFFFFFFF'}};});
  sheet.autoFilter='A1:X1';
  return new Blob([await book.xlsx.writeBuffer()],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}
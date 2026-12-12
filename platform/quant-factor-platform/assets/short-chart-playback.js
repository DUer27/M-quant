import {mountChartPlayback} from './chart-playback.js?v=20261212-daily-state';

// 保留三银行示例原有控件与导出入口，共用项目回测的日期回放实现。
export function mountShortChartPlayback({container,controls}){
  return mountChartPlayback({container,controls,fieldAttribute:'data-sb',fieldPrefix:'playback-',compactTitle:'三银行验证'});
}

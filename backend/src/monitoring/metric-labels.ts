/**
 * 수집기(Alloy)가 통과시키는 label 값 형식. 벗어나면 그 series 전체가 조용히 빠진다.
 * stage·outcome·cache·task 값은 코드에 고정된 집합이어야 하고 이 형식을 따라야 한다.
 */
export const METRIC_LABEL_VALUE_PATTERN = /^[a-z0-9_]{1,32}$/;

import {
  describeHeader as sharedDescribeHeader,
  describeWorkStatus as sharedDescribeWorkStatus,
  type DescribeHeaderInput,
  type DescribeWorkStatusInput,
  type HeaderModel,
  type HeaderState,
  type WorkStatus,
} from "../../../shared/conversation/processHeader";
import { t } from "./i18n";

export type { DescribeHeaderInput, DescribeWorkStatusInput, HeaderModel, HeaderState, WorkStatus };

export function describeHeader(input: DescribeHeaderInput): HeaderModel {
  return sharedDescribeHeader(input, t);
}

export function describeWorkStatus(input: DescribeWorkStatusInput): WorkStatus | null {
  return sharedDescribeWorkStatus(input, t);
}

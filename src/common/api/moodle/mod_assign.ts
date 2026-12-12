import { assertExtensionContext } from "../../util/context";
import { callMoodleMobileAPI } from "./mobileAPI";

assertExtensionContext("background");

export type GetAssignmentsRequest = {
    courseids?: number[];
    capabilities?: string[];
    includenotenrolledcourses?: boolean;
};

export type AssignIntroAttachment = {
    filename: string;
    filepath?: string;
    filesize: number;
    fileurl: string;
    timemodified: number;
    mimetype?: string;
    isexternalfile?: boolean;
};

export type MoodleAssignment = {
    id: number;
    cmid: number;
    course: number;
    name: string;
    nosubmissions?: number;
    submissiondrafts?: number;
    sendnotifications?: number;
    sendlatenotifications?: number;
    sendstudentnotifications?: number;
    duedate?: number;
    allowsubmissionsfromdate?: number;
    grade?: number;
    timemodified?: number;
    completionsubmit?: number;
    cutoffdate?: number;
    gradingduedate?: number;
    teamsubmission?: number;
    requireallteammemberssubmit?: number;
    teamsubmissiongroupingid?: number;
    blindmarking?: number;
    hidegrader?: number;
    revealidentities?: number;
    attemptreopenmethod?: string;
    maxattempts?: number;
    markingworkflow?: number;
    markingallocation?: number;
    requiresubmissionstatement?: number;
    preventsubmissionnotingroup?: number;
    intro?: string;
    introformat?: number;
    introfiles?: AssignIntroAttachment[];
    introattachments?: AssignIntroAttachment[];
};

export type AssignmentCourse = {
    id: number;
    fullname?: string;
    shortname?: string;
    timemodified?: number;
    assignments: MoodleAssignment[];
};

export type GetAssignmentsResponse = {
    courses: AssignmentCourse[];
    warnings?: {
        item?: string;
        itemid?: number;
        warningcode: string;
        message: string;
    }[];
};

/**
 * 課題（mod_assign）と添付ファイル（introattachments）の一覧を取得する
 *
 * @param request - 引数
 * @returns 課題一覧レスポンス
 */
export async function mod_assign_get_assignments(
    request: GetAssignmentsRequest = {}
): Promise<GetAssignmentsResponse> {
    return await callMoodleMobileAPI<GetAssignmentsRequest, GetAssignmentsResponse>({
        methodname: "mod_assign_get_assignments",
        args: request,
    });
}

import { MoodleCourse } from "@/common/course/provider/moodle";
import { RemoteMaterialItem } from "../types";

/**
 * コース資料を取得するソースの抽象インターフェース。
 * Mobile Web Service API 版のほか、将来の WebScrape フォールバック版を差し替え可能にする。
 */
export interface CourseMaterialSource {
    readonly id: string;
    /** 受講中のコース一覧を取得する */
    listCourses(): Promise<MoodleCourse[]>;
    /** 指定コースの資料（resource / folder / assign添付）を取得する */
    listCourseMaterials(course: MoodleCourse, courseDisplayName: string): Promise<RemoteMaterialItem[]>;
}

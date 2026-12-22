import { Button } from "antd";
import { ClockCircleOutlined } from "@ant-design/icons";
import { RelativeTimeText } from "@cocalc/frontend/components/time-ago";

/** A compact "Auto Shutdown in 5 hours" link that opens the timer dialog. */
export default function VmShutdownButton({
  name,
  stopAt,
  onClick,
}: {
  name: string;
  stopAt: string | Date;
  onClick: () => void;
}) {
  return (
    <Button
      type="link"
      size="small"
      aria-label={`Auto Shutdown: change shutdown timer for ${name}`}
      onClick={onClick}
      icon={<ClockCircleOutlined aria-hidden />}
      style={{
        height: "auto",
        padding: 0,
        textAlign: "left",
        whiteSpace: "normal",
      }}
    >
      <span>
        <span>Auto Shutdown</span>{" "}
        <RelativeTimeText date={new Date(stopAt)} live />
      </span>
    </Button>
  );
}

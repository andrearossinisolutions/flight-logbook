"use client";

import { TrashIcon } from "@/components/icons";

type DeleteMovementButtonProps = {
  label?: string;
  iconOnly?: boolean;
  labeled?: boolean;
  confirmMessage?: string;
};

export function DeleteMovementButton({
  label = "Elimina",
  iconOnly = false,
  labeled = false,
  confirmMessage = "Sei sicuro di voler eliminare questo movimento?",
}: DeleteMovementButtonProps) {
  return (
    <button
      type="submit"
      className={labeled ? "row-action danger" : `btn ${iconOnly ? "icon-btn danger" : ""}`.trim()}
      style={iconOnly || labeled ? undefined : { background: "#b91c1c" }}
      aria-label={label}
      title={label}
      onClick={(e) => {
        const confirmed = window.confirm(confirmMessage);

        if (!confirmed) {
          e.preventDefault();
        }
      }}
    >
      {labeled ? (
        <>
          <span className="row-action-icon"><TrashIcon size={18} /></span>
          <span>Elimina</span>
        </>
      ) : iconOnly ? (
        <TrashIcon size={18} />
      ) : (
        label
      )}
    </button>
  );
}

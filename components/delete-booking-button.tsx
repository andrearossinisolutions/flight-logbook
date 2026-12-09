"use client";

import { TrashIcon } from "@/components/icons";

type DeleteBookingButtonProps = {
  label?: string;
  iconOnly?: boolean;
  labeled?: boolean;
};

export function DeleteBookingButton({
  label = "Elimina prenotazione",
  iconOnly = false,
  labeled = false,
}: DeleteBookingButtonProps) {
  return (
    <button
      type="submit"
      className={labeled ? "row-action danger" : `btn ${iconOnly ? "icon-btn danger" : ""}`.trim()}
      style={iconOnly || labeled ? undefined : { background: "#b91c1c" }}
      aria-label={label}
      title={label}
      onClick={(e) => {
        const confirmed = window.confirm(
          "Sei sicuro di voler eliminare questa prenotazione?"
        );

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

-- When HQ first saw the order on screen; null = still shown as new in the menu.
ALTER TABLE "OnlineOrder" ADD COLUMN "seenAt" TIMESTAMP(3);

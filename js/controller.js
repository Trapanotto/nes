// ============================================================================
// Controller
// ============================================================================
class Controller {
    constructor() {
        this.buttons = 0;
        this.index = 0;
        this.strobe = 0;
    }

    setButtons(buttons) {
        this.buttons = buttons;
    }

    write(val) {
        this.strobe = val & 1;
        if (this.strobe) {
            this.index = 0;
        }
    }

    // Returns bit 0 of the serial shift register. While strobe is high the
    // register keeps reloading, so button A is returned. After all 8 buttons
    // an official controller returns 1.
    read() {
        if (this.strobe) return this.buttons & 1;
        if (this.index >= 8) return 1;
        return (this.buttons >> this.index++) & 1;
    }
}
